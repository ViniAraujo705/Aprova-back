import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { PlansModule } from '../plans/plans.module';
import { MetaModule } from '../meta/meta.module';
import { SOCIAL_PUBLISH_QUEUE } from './social-posts.constants';
import { SocialPostsController } from './social-posts.controller';
import { SocialPostsService } from './social-posts.service';
import { SocialPublishQueue } from './social-publish.queue';
import { MetaPublisherService } from './meta-publisher.service';
import { SocialPublishProcessor } from './social-publish.processor';

// Mesma situacao do VideosModule: o servico worker separado ainda nao
// existe no Railway, entao o consumidor (SocialPublishProcessor) tambem e
// registrado no processo web - senao nada publicaria. Quando o worker
// subir, os dois consomem a mesma fila sem risco de publicar em dobro (o
// processor so publica depois de "pegar" o alvo num update condicional).
@Module({
  imports: [
    BullModule.registerQueue({ name: SOCIAL_PUBLISH_QUEUE }),
    PlansModule,
    MetaModule,
  ],
  controllers: [SocialPostsController],
  providers: [
    SocialPostsService,
    SocialPublishQueue,
    MetaPublisherService,
    SocialPublishProcessor,
  ],
})
export class SocialPostsModule {}
