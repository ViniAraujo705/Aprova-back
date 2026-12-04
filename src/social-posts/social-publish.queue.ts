import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  PUBLISH_ATTEMPTS,
  PUBLISH_TARGET_JOB,
  PublishTargetJobData,
  SOCIAL_PUBLISH_QUEUE,
} from './social-posts.constants';

/**
 * Lado produtor da fila de publicacao. Um job atrasado por alvo
 * (delay = horario agendado - agora), com jobId = id do alvo: assim
 * editar/cancelar acha e remove o job certo.
 *
 * Se o Redis falhar ao enfileirar, so registra: o cron de varredura
 * (SocialPostsService.sweep) reenfileira alvos vencidos sem job.
 */
@Injectable()
export class SocialPublishQueue {
  private readonly logger = new Logger(SocialPublishQueue.name);

  constructor(
    @InjectQueue(SOCIAL_PUBLISH_QUEUE)
    private readonly queue: Queue<PublishTargetJobData>,
  ) {}

  async schedule(targetId: string, runAt: Date): Promise<void> {
    try {
      await this.remove(targetId);
      await this.queue.add(
        PUBLISH_TARGET_JOB,
        { targetId },
        {
          jobId: targetId,
          delay: Math.max(0, runAt.getTime() - Date.now()),
          attempts: PUBLISH_ATTEMPTS,
          backoff: { type: 'exponential', delay: 60_000 },
          removeOnComplete: true,
          removeOnFail: 200,
        },
      );
    } catch (err) {
      this.logger.error(
        `Nao foi possivel enfileirar a publicacao ${targetId}: ${(err as Error).message}`,
      );
    }
  }

  /** Remove o job do alvo, se existir e ainda nao estiver rodando. */
  async remove(targetId: string): Promise<void> {
    try {
      const job = await this.queue.getJob(targetId);
      if (!job) return;
      const state = await job.getState();
      if (state === 'active') return;
      await job.remove();
    } catch (err) {
      this.logger.warn(
        `Nao foi possivel remover o job ${targetId}: ${(err as Error).message}`,
      );
    }
  }

  async has(targetId: string): Promise<boolean> {
    try {
      return !!(await this.queue.getJob(targetId));
    } catch {
      // Redis fora: assume que existe pra varredura nao duplicar.
      return true;
    }
  }
}
