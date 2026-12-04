import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PlansModule } from '../plans/plans.module';
import { MetaController } from './meta.controller';
import { MetaGraphService } from './meta-graph.service';
import { MetaService } from './meta.service';

@Module({
  imports: [
    // Mesmo esquema do GoogleCalendarModule: JwtService proprio so pra
    // assinar/validar o `state` do OAuth (mesmo JWT_SECRET).
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET'),
      }),
    }),
    PlansModule,
  ],
  controllers: [MetaController],
  providers: [MetaGraphService, MetaService],
  // MetaGraphService e reaproveitado pelo publicador (src/social-posts).
  exports: [MetaGraphService, MetaService],
})
export class MetaModule {}
