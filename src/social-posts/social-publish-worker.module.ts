import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { MetaGraphService } from '../meta/meta-graph.service';
import { SOCIAL_PUBLISH_QUEUE } from './social-posts.constants';
import { MetaPublisherService } from './meta-publisher.service';
import { SocialPublishProcessor } from './social-publish.processor';

/**
 * Consumidor da fila de publicacao para o processo worker
 * (src/main-worker.ts). So o necessario pra publicar: nao importa
 * MetaModule (que traz controller/JWT do OAuth), so o cliente da Graph API.
 */
@Module({
  imports: [BullModule.registerQueue({ name: SOCIAL_PUBLISH_QUEUE })],
  providers: [MetaGraphService, MetaPublisherService, SocialPublishProcessor],
})
export class SocialPublishWorkerModule {}
