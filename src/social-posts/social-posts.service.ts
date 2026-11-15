import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  Prisma,
  SocialPostStatus,
  UserRole,
  VideoStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlansService } from '../plans/plans.service';
import { AuthUser } from '../auth/decorators/current-user.decorator';
import { assertProjectAccess } from '../common/project-access.util';
import { SocialPublishQueue } from './social-publish.queue';
import { aggregateStatus } from './social-posts.status';
import {
  AGENDAMENTO_MAX_DIAS,
  FORMATOS_POR_PLATAFORMA,
} from './social-posts.constants';
import { CreateScheduledPostDto } from './dto/create-scheduled-post.dto';
import { UpdateScheduledPostDto } from './dto/update-scheduled-post.dto';
import { ListScheduledPostsDto } from './dto/list-scheduled-posts.dto';

// Alvo em `publicando` ha mais que isso: o processo caiu no meio. NAO
// tenta de novo sozinho (podia ter publicado) - marca erro e a equipe
// decide se tenta de novo.
const PUBLICANDO_TIMEOUT_MS = 30 * 60_000;
// Alvo agendado vencido ha mais que isso sem job no Redis: reenfileira.
const SWEEP_GRACE_MS = 2 * 60_000;
// Tolerancia pra "publicar agora" / relogio do navegador adiantado.
const PAST_TOLERANCE_MS = 60_000;

const POST_INCLUDE = {
  video: {
    select: {
      id: true,
      nomeArquivo: true,
      thumbnailUrl: true,
      projectId: true,
    },
  },
  cliente: { select: { id: true, nome: true } },
  criadoPor: { select: { id: true, nome: true } },
  targets: {
    orderBy: { criadoEm: 'asc' },
    include: {
      profile: {
        select: {
          id: true,
          plataforma: true,
          nome: true,
          username: true,
          fotoUrl: true,
          ativo: true,
        },
      },
    },
  },
} satisfies Prisma.ScheduledPostInclude;

type PostWithRelations = Prisma.ScheduledPostGetPayload<{
  include: typeof POST_INCLUDE;
}>;

/**
 * Agendamento de publicacoes (Instagram + Facebook). Este service so cria,
 * edita, cancela e lista - quem publica no horario e o
 * SocialPublishProcessor, a partir dos jobs atrasados de SocialPublishQueue.
 */
@Injectable()
export class SocialPostsService {
  private readonly logger = new Logger(SocialPostsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlansService,
    private readonly queue: SocialPublishQueue,
  ) {}

  async create(user: AuthUser, dto: CreateScheduledPostDto) {
    await this.plans.assertFeature(user.accountId, 'publishContent');

    const video = await this.prisma.video.findFirst({
      where: { id: dto.videoId, project: { accountId: user.accountId } },
      select: {
        id: true,
        status: true,
        arquivoRemovidoEm: true,
        projectId: true,
        project: { select: { clientId: true } },
      },
    });
    if (!video) throw new NotFoundException('Video nao encontrado');
    await assertProjectAccess(this.prisma, video.projectId, user);
    if (video.status !== VideoStatus.aprovado) {
      throw new BadRequestException(
        'So da para agendar a publicacao de um video aprovado pelo cliente.',
      );
    }
    if (video.arquivoRemovidoEm) {
      throw new BadRequestException(
        'O arquivo deste video foi removido do armazenamento.',
      );
    }

    const agendadoPara = this.parseWhen(dto.agendadoPara);
    await this.assertTargets(user.accountId, dto.targets);

    const post = await this.prisma.scheduledPost.create({
      data: {
        accountId: user.accountId,
        videoId: video.id,
        clienteId: video.project.clientId,
        criadoPorId: user.id,
        legenda: dto.legenda?.trim() ?? '',
        agendadoPara,
        targets: {
          create: dto.targets.map((t) => ({
            profileId: t.profileId,
            formato: t.formato,
          })),
        },
      },
      include: POST_INCLUDE,
    });

    for (const target of post.targets) {
      await this.queue.schedule(target.id, agendadoPara);
    }
    return this.toView(post);
  }

  async list(user: AuthUser, query: ListScheduledPostsDto) {
    const where: Prisma.ScheduledPostWhereInput = {
      accountId: user.accountId,
      ...(query.clienteId && { clienteId: query.clienteId }),
      ...(query.videoId && { videoId: query.videoId }),
      ...((query.from || query.to) && {
        agendadoPara: {
          ...(query.from && { gte: new Date(query.from) }),
          ...(query.to && { lte: new Date(query.to) }),
        },
      }),
      // Editor so ve publicacoes de videos dos projetos dele.
      ...(user.role === UserRole.editor && {
        video: { project: { members: { some: { userId: user.id } } } },
      }),
    };
    const posts = await this.prisma.scheduledPost.findMany({
      where,
      orderBy: { agendadoPara: 'asc' },
      take: 500,
      include: POST_INCLUDE,
    });
    return posts.map((post) => this.toView(post));
  }

  async get(user: AuthUser, id: string) {
    return this.toView(await this.getOwned(user, id));
  }

  /** Edita legenda/horario enquanto nenhum alvo comecou a publicar. */
  async update(user: AuthUser, id: string, dto: UpdateScheduledPostDto) {
    const post = await this.getOwned(user, id);
    const pending = post.targets.filter(
      (t) => t.status === SocialPostStatus.agendado,
    );
    if (
      pending.length === 0 ||
      post.targets.some((t) => t.status === SocialPostStatus.publicando)
    ) {
      throw new ConflictException(
        'Esta publicacao ja comecou a sair e nao pode mais ser editada.',
      );
    }
    const agendadoPara =
      dto.agendadoPara !== undefined
        ? this.parseWhen(dto.agendadoPara)
        : post.agendadoPara;

    const updated = await this.prisma.scheduledPost.update({
      where: { id },
      data: {
        ...(dto.legenda !== undefined && { legenda: dto.legenda.trim() }),
        agendadoPara,
      },
      include: POST_INCLUDE,
    });
    if (agendadoPara.getTime() !== post.agendadoPara.getTime()) {
      for (const target of pending) {
        await this.queue.schedule(target.id, agendadoPara);
      }
    }
    return this.toView(updated);
  }

  /** Cancela o que ainda nao saiu. O que ja foi publicado fica como esta. */
  async cancel(user: AuthUser, id: string) {
    const post = await this.getOwned(user, id);
    const pending = post.targets.filter(
      (t) => t.status === SocialPostStatus.agendado,
    );
    if (pending.length === 0) {
      throw new ConflictException('Nao ha nada agendado para cancelar.');
    }
    await this.prisma.scheduledPostTarget.updateMany({
      where: {
        id: { in: pending.map((t) => t.id) },
        status: SocialPostStatus.agendado,
      },
      data: { status: SocialPostStatus.cancelado },
    });
    for (const target of pending) {
      await this.queue.remove(target.id);
    }
    return this.toView(await this.refreshStatus(id));
  }

  /** Tenta de novo um alvo que falhou (publica agora). */
  async retryTarget(user: AuthUser, id: string, targetId: string) {
    const post = await this.getOwned(user, id);
    const target = post.targets.find((t) => t.id === targetId);
    if (!target) throw new NotFoundException('Destino nao encontrado');
    if (target.status !== SocialPostStatus.erro) {
      throw new ConflictException(
        'So da para tentar de novo um destino com erro.',
      );
    }
    await this.prisma.scheduledPostTarget.update({
      where: { id: targetId },
      data: { status: SocialPostStatus.agendado, erro: null },
    });
    // Se o horario original ja passou, sai agora.
    await this.queue.schedule(targetId, new Date());
    return this.toView(await this.refreshStatus(id));
  }

  /**
   * Rede de seguranca da fila (so no processo web, onde roda o
   * ScheduleModule):
   * - alvo agendado e vencido sem job no Redis (Redis reiniciou, falha ao
   *   enfileirar) -> reenfileira;
   * - alvo preso em `publicando` (processo caiu no meio) -> erro.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async sweep(): Promise<void> {
    try {
      const now = Date.now();
      const overdue = await this.prisma.scheduledPostTarget.findMany({
        where: {
          status: SocialPostStatus.agendado,
          post: { agendadoPara: { lt: new Date(now - SWEEP_GRACE_MS) } },
        },
        select: { id: true },
        take: 200,
      });
      for (const target of overdue) {
        if (!(await this.queue.has(target.id))) {
          this.logger.warn(`Reenfileirando publicacao sem job: ${target.id}`);
          await this.queue.schedule(target.id, new Date());
        }
      }

      const stuck = await this.prisma.scheduledPostTarget.findMany({
        where: {
          status: SocialPostStatus.publicando,
          atualizadoEm: { lt: new Date(now - PUBLICANDO_TIMEOUT_MS) },
        },
        select: { id: true, postId: true },
      });
      for (const target of stuck) {
        await this.prisma.scheduledPostTarget.update({
          where: { id: target.id },
          data: {
            status: SocialPostStatus.erro,
            erro: 'A publicação foi interrompida. Confira no perfil se ela saiu antes de tentar de novo.',
          },
        });
        await this.refreshStatus(target.postId);
      }
    } catch (err) {
      this.logger.error(
        `Falha na varredura de publicacoes: ${(err as Error).message}`,
      );
    }
  }

  /* ------------------------------------------------------------------------ */

  private parseWhen(value: string | undefined): Date {
    if (!value) return new Date();
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('Data de agendamento invalida');
    }
    if (date.getTime() < Date.now() - PAST_TOLERANCE_MS) {
      throw new BadRequestException('Escolha um horario no futuro.');
    }
    if (date.getTime() > Date.now() + AGENDAMENTO_MAX_DIAS * 86_400_000) {
      throw new BadRequestException(
        `Da para agendar com no maximo ${AGENDAMENTO_MAX_DIAS} dias de antecedencia.`,
      );
    }
    return date;
  }

  private async assertTargets(
    accountId: string,
    targets: CreateScheduledPostDto['targets'],
  ): Promise<void> {
    const keys = new Set(targets.map((t) => `${t.profileId}:${t.formato}`));
    if (keys.size !== targets.length) {
      throw new BadRequestException('Destino repetido na publicacao.');
    }
    const ids = [...new Set(targets.map((t) => t.profileId))];
    const profiles = await this.prisma.socialProfile.findMany({
      where: { id: { in: ids }, accountId },
      select: {
        id: true,
        plataforma: true,
        ativo: true,
        pageTokenEnc: true,
        nome: true,
      },
    });
    for (const target of targets) {
      const profile = profiles.find((p) => p.id === target.profileId);
      if (!profile) throw new NotFoundException('Perfil nao encontrado');
      if (!profile.ativo || !profile.pageTokenEnc) {
        throw new BadRequestException(
          `O perfil ${profile.nome} esta sem acesso. Reconecte Instagram e Facebook em Integracoes.`,
        );
      }
      if (
        !FORMATOS_POR_PLATAFORMA[profile.plataforma].includes(target.formato)
      ) {
        throw new BadRequestException(
          `Formato ${target.formato} nao existe para ${profile.plataforma}.`,
        );
      }
    }
  }

  private async getOwned(
    user: AuthUser,
    id: string,
  ): Promise<PostWithRelations> {
    const post = await this.prisma.scheduledPost.findFirst({
      where: { id, accountId: user.accountId },
      include: POST_INCLUDE,
    });
    if (!post) throw new NotFoundException('Publicacao nao encontrada');
    await assertProjectAccess(this.prisma, post.video.projectId, user);
    return post;
  }

  private async refreshStatus(postId: string): Promise<PostWithRelations> {
    const targets = await this.prisma.scheduledPostTarget.findMany({
      where: { postId },
      select: { status: true },
    });
    return this.prisma.scheduledPost.update({
      where: { id: postId },
      data: { status: aggregateStatus(targets.map((t) => t.status)) },
      include: POST_INCLUDE,
    });
  }

  private toView(post: PostWithRelations) {
    return {
      id: post.id,
      legenda: post.legenda,
      agendadoPara: post.agendadoPara.toISOString(),
      status: post.status,
      criadoEm: post.criadoEm.toISOString(),
      video: post.video,
      cliente: post.cliente,
      criadoPor: post.criadoPor,
      targets: post.targets.map((t) => ({
        id: t.id,
        formato: t.formato,
        status: t.status,
        permalink: t.permalink,
        erro: t.erro,
        tentativas: t.tentativas,
        publicadoEm: t.publicadoEm?.toISOString() ?? null,
        profile: t.profile,
      })),
    };
  }
}
