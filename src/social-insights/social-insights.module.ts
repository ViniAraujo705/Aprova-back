import { Module } from '@nestjs/common';
import { PlansModule } from '../plans/plans.module';
import { MetaModule } from '../meta/meta.module';
import { MetaInsightsClient } from './meta-insights.client';
import { SocialInsightsController } from './social-insights.controller';
import { SocialInsightsService } from './social-insights.service';

// Cron diario roda no processo web (mesmo esquema da varredura de
// publicacoes em SocialPostsService).
@Module({
  imports: [PlansModule, MetaModule],
  controllers: [SocialInsightsController],
  providers: [MetaInsightsClient, SocialInsightsService],
})
export class SocialInsightsModule {}
