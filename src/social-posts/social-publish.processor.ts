import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';
import { NotificationType, SocialPostStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { decryptSecret } from '../common/crypto.util';
import { MetaGraphError } from '../meta/meta-graph.service';
import { MetaPublisherService } from './meta-publisher.service';
import { aggregateStatus } from './social-posts.status';
import {
  PUBLISH_ATTEMPTS,
  PublishTargetJobData,
  SOCIAL_PUBLISH_QUEUE,
} from './social-posts.constants';

/**
 * Consumidor da fila de publicacao: no horario agendado, publica UM alvo
 * (perfil + formato) de um ScheduledPost.
 *
 * Contra publicacao em dobro: o alvo so e publicado depois de passar de
 * `agendado` para `publicando` num updateMany condicional - se dois
 * workers pegarem o mesmo alvo, so um ganha. Em erro transitorio o alvo
 * volta pra `agendado` e o BullMQ tenta de novo (backoff); na ultima
 * tentativa ou em erro definitivo, vai pra `erro` e avisa a equipe.
 */
@Processor(SOCIAL_PUBLISH_QUEUE, {
  concurrency: Number(process.env.SOCIAL_PUBLISH_CONCURRENCY) || 3,
  // Publicacao de video do Instagram espera a Meta processar (minutos):
  // o lock precisa durar mais que o padrao.
  lockDuration: 5 * 60_000,
})
export class SocialPublishProcessor extends WorkerHost {
  private readonly logger = new Logger(SocialPublishProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly publisher: MetaPublisherService,
  ) {
    super();
  }

  async process(job: Job<PublishTargetJobData>): Promise<void> {
    const { targetId } = job.data;

    const claimed = await this.prisma.scheduledPostTarget.updateMany({
      where: { id: targetId, status: SocialPostStatus.agendado },
      data: {
        status: SocialPostStatus.publicando,
        tentativas: { increment: 1 },
      },
    });
    if (claimed.count === 0) {
      // Cancelado, ja publicado ou pego por outro worker.
      return;
    }

    const target = await this.prisma.scheduledPostTarget.findUnique({
      where: { id: targetId },
      include: {
        profile: true,
        post: {
          include: {
            video: {
              select: { id: true, urlStorage: true, arquivoRemovidoEm: true },
            },
          },
        },
      },
    });
    if (!target) return;

    // Horario foi adiado depois de o job entrar na fila (corrida rara com a
    // edicao): devolve e deixa o job novo cuidar.
    if (target.post.agendadoPara.getTime() > Date.now() + 60_000) {
      await this.setStatus(targetId, SocialPostStatus.agendado);
      return;
    }

    try {
      if (target.post.video.arquivoRemovidoEm) {
        throw new MetaGraphError(
          'O arquivo do vídeo foi removido do armazenamento.',
          null,
          null,
          false,
          false,
        );
      }
      if (!target.profile.ativo || !target.profile.pageTokenEnc) {
        throw new MetaGraphError(
          'Perfil sem acesso: reconecte Instagram e Facebook em Integrações.',
          null,
          null,
          false,
          true,
        );
      }

      const result = await this.publisher.publish({
        formato: target.formato,
        externalId: target.profile.externalId,
        pageToken: decryptSecret(target.profile.pageTokenEnc),
        videoUrl: target.post.video.urlStorage,
        legenda: target.post.legenda,
      });

      await this.prisma.scheduledPostTarget.update({
        where: { id: targetId },
        data: {
          status: SocialPostStatus.publicado,
          externalMediaId: result.externalMediaId,
          permalink: result.permalink,
          erro: null,
          publicadoEm: new Date(),
        },
      });
      await this.afterChange(target.postId, targetId, true);
    } catch (err) {
      const error =
        err instanceof MetaGraphError
          ? err
          : new MetaGraphError((err as Error).message, null, null, true, false);
      const lastAttempt =
        job.attemptsMade + 1 >= (job.opts.attempts ?? PUBLISH_ATTEMPTS);

      if (error.transient && !lastAttempt) {
        this.logger.warn(
          `Publicacao ${targetId} falhou (vai tentar de novo): ${error.message}`,
        );
        await this.setStatus(
          targetId,
          SocialPostStatus.agendado,
          error.message,
        );
        throw error;
      }

      this.logger.error(`Publicacao ${targetId} falhou: ${error.message}`);
      await this.setStatus(targetId, SocialPostStatus.erro, error.message);
      await this.afterChange(target.postId, targetId, false);
      throw new UnrecoverableError(error.message);
    }
  }

  private async setStatus(
    targetId: string,
    status: SocialPostStatus,
    erro?: string,
  ): Promise<void> {
    await this.prisma.scheduledPostTarget.update({
      where: { id: targetId },
      data: {
        status,
        ...(erro !== undefined && { erro: erro.slice(0, 1000) }),
      },
    });
  }

  /** Recalcula o status do post e avisa quem agendou + owners. */
  private async afterChange(
    postId: string,
    targetId: string,
    ok: boolean,
  ): Promise<void> {
    const post = await this.prisma.scheduledPost.findUnique({
      where: { id: postId },
      select: {
        accountId: true,
        videoId: true,
        criadoPorId: true,
        targets: { select: { status: true } },
      },
    });
    if (!post) return;
    await this.prisma.scheduledPost.update({
      where: { id: postId },
      data: { status: aggregateStatus(post.targets.map((t) => t.status)) },
    });

    const owners = await this.prisma.membership.findMany({
      where: { accountId: post.accountId, role: UserRole.owner },
      select: { userId: true },
    });
    const userIds = new Set(owners.map((o) => o.userId));
    if (post.criadoPorId) userIds.add(post.criadoPorId);

    const type = ok
      ? NotificationType.publicacao_ok
      : NotificationType.publicacao_erro;
    await this.prisma.notification.createMany({
      data: [...userIds].map((userId) => ({
        accountId: post.accountId,
        userId,
        videoId: post.videoId,
        type,
        chave: `publicacao:${targetId}:${type}`,
      })),
      skipDuplicates: true,
    });
  }
}
