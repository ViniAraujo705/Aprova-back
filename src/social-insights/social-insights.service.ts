import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma, SocialPlataforma, SocialProfile } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { decryptSecret } from '../common/crypto.util';
import { MetaGraphError } from '../meta/meta-graph.service';
import {
  Metricas,
  MetaInsightsClient,
  MidiaComInsights,
} from './meta-insights.client';

const TIME_ZONE = 'America/Sao_Paulo';
// Janela sincronizada com a Meta. A tela filtra dentro dela (7/30/90 dias).
const JANELA_DIAS = 90;
// Botao "Atualizar": no maximo uma ida a Meta por perfil nesse intervalo.
const REFRESH_MIN_MS = 10 * 60_000;

export interface PerfilInsightsView {
  id: string;
  plataforma: SocialPlataforma;
  nome: string;
  username: string | null;
  fotoUrl: string | null;
  ativo: boolean;
  seguidores: number | null;
  sincronizadoEm: string | null;
  erro: string | null;
  totais: Metricas & { publicacoes: number };
}

export interface PublicacaoInsightsView {
  id: string;
  profileId: string;
  plataforma: SocialPlataforma;
  tipo: string;
  midiaTipo: string | null;
  legenda: string | null;
  thumbUrl: string | null;
  permalink: string | null;
  publicadoEm: string;
  metricas: Metricas;
}

export interface ClienteInsightsView {
  dias: number;
  perfis: PerfilInsightsView[];
  publicacoes: PublicacaoInsightsView[];
}

const SOMAVEIS: (keyof Metricas)[] = [
  'views',
  'alcance',
  'curtidas',
  'comentarios',
  'compartilhamentos',
  'salvamentos',
  'interacoes',
  'cliques',
];

/**
 * Insights das redes de cada cliente: todas as publicacoes dos perfis
 * vinculados a ele (nao so as que sairam pelo Check), com cache em
 * SocialMediaInsight. Cron diario mantem o cache; a tela le do banco.
 */
@Injectable()
export class SocialInsightsService {
  private readonly logger = new Logger(SocialInsightsService.name);
  private cronRodando = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: MetaInsightsClient,
  ) {}

  async forClient(
    accountId: string,
    clienteId: string,
    dias: number,
  ): Promise<ClienteInsightsView> {
    await this.assertClient(accountId, clienteId);
    const desde = new Date(Date.now() - dias * 86_400_000);
    const profiles = await this.prisma.socialProfile.findMany({
      where: { accountId, clienteId },
      orderBy: [{ ativo: 'desc' }, { plataforma: 'asc' }, { nome: 'asc' }],
      include: {
        midias: {
          where: { publicadoEm: { gte: desde } },
          orderBy: { publicadoEm: 'desc' },
        },
      },
    });

    const perfis: PerfilInsightsView[] = [];
    const publicacoes: PublicacaoInsightsView[] = [];
    for (const profile of profiles) {
      const totais: Metricas & { publicacoes: number } = {
        publicacoes: profile.midias.length,
      };
      for (const midia of profile.midias) {
        const metricas = (midia.metricas ?? {}) as Metricas;
        for (const key of SOMAVEIS) {
          const value = metricas[key];
          if (typeof value === 'number')
            totais[key] = (totais[key] ?? 0) + value;
        }
        publicacoes.push({
          id: midia.id,
          profileId: profile.id,
          plataforma: profile.plataforma,
          tipo: midia.tipo,
          midiaTipo: midia.midiaTipo,
          legenda: midia.legenda,
          thumbUrl: midia.thumbUrl,
          permalink: midia.permalink,
          publicadoEm: midia.publicadoEm.toISOString(),
          metricas,
        });
      }
      perfis.push({
        id: profile.id,
        plataforma: profile.plataforma,
        nome: profile.nome,
        username: profile.username,
        fotoUrl: profile.fotoUrl,
        ativo: profile.ativo,
        seguidores: profile.seguidores,
        sincronizadoEm: profile.insightsSyncEm?.toISOString() ?? null,
        erro: profile.insightsErro,
        totais,
      });
    }
    publicacoes.sort((a, b) => b.publicadoEm.localeCompare(a.publicadoEm));
    return { dias, perfis, publicacoes };
  }

  /** Botao "Atualizar": busca de novo na Meta os perfis ativos do cliente. */
  async refreshClient(
    accountId: string,
    clienteId: string,
    dias: number,
  ): Promise<ClienteInsightsView> {
    await this.assertClient(accountId, clienteId);
    const profiles = await this.prisma.socialProfile.findMany({
      where: { accountId, clienteId, ativo: true, pageTokenEnc: { not: null } },
    });
    const agora = Date.now();
    const pendentes = profiles.filter(
      (p) =>
        !p.insightsSyncEm ||
        agora - p.insightsSyncEm.getTime() >= REFRESH_MIN_MS,
    );
    if (profiles.length > 0 && pendentes.length === 0) {
      throw new HttpException(
        'Os números foram atualizados há pouco. Tente de novo em alguns minutos.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    for (const profile of pendentes) await this.syncProfile(profile);
    return this.forClient(accountId, clienteId, dias);
  }

  /** Todo dia cedo: atualiza os perfis ativos vinculados a algum cliente. */
  @Cron('0 6 * * *', { timeZone: TIME_ZONE })
  async syncAll(): Promise<void> {
    if (this.cronRodando) return;
    this.cronRodando = true;
    try {
      const profiles = await this.prisma.socialProfile.findMany({
        where: {
          ativo: true,
          clienteId: { not: null },
          pageTokenEnc: { not: null },
        },
      });
      for (const profile of profiles) await this.syncProfile(profile);
      this.logger.log(`Insights sincronizados: ${profiles.length} perfil(is)`);
    } catch (err) {
      this.logger.error(`Falha no cron de insights: ${(err as Error).message}`);
    } finally {
      this.cronRodando = false;
    }
  }

  /** Busca seguidores + publicacoes da janela e grava no cache. Nunca lanca. */
  async syncProfile(profile: SocialProfile): Promise<void> {
    if (!profile.pageTokenEnc) return;
    const desde = new Date(Date.now() - JANELA_DIAS * 86_400_000);
    try {
      const token = decryptSecret(profile.pageTokenEnc);
      const ig = profile.plataforma === SocialPlataforma.instagram;
      const seguidores = ig
        ? await this.client.instagramSeguidores(profile.externalId, token)
        : await this.client.facebookSeguidores(profile.externalId, token);
      const midias = ig
        ? await this.client.instagramMidias(profile.externalId, token, desde)
        : await this.client.facebookPosts(profile.externalId, token, desde);

      for (const midia of midias) await this.upsertMidia(profile.id, midia);
      await this.prisma.socialProfile.update({
        where: { id: profile.id },
        data: { seguidores, insightsSyncEm: new Date(), insightsErro: null },
      });
    } catch (err) {
      const message = this.mensagemErro(err);
      this.logger.warn(
        `Insights do perfil ${profile.id}: ${(err as Error).message}`,
      );
      await this.prisma.socialProfile
        .update({
          where: { id: profile.id },
          data: { insightsSyncEm: new Date(), insightsErro: message },
        })
        .catch(() => undefined);
    }
  }

  private async upsertMidia(
    profileId: string,
    midia: MidiaComInsights,
  ): Promise<void> {
    const data = {
      tipo: midia.tipo,
      midiaTipo: midia.midiaTipo,
      legenda: midia.legenda?.slice(0, 2200) ?? null,
      thumbUrl: midia.thumbUrl,
      permalink: midia.permalink,
      publicadoEm: midia.publicadoEm,
      metricas: midia.metricas as Prisma.InputJsonValue,
    };
    await this.prisma.socialMediaInsight.upsert({
      where: {
        profileId_externalId: { profileId, externalId: midia.externalId },
      },
      create: { profileId, externalId: midia.externalId, ...data },
      update: data,
    });
  }

  private mensagemErro(err: unknown): string {
    if (err instanceof MetaGraphError) {
      if (err.tokenInvalid) {
        return 'A conexão com a Meta expirou ou foi removida. Reconecte em Integrações.';
      }
      const code = err.code ?? 0;
      if (code === 10 || (code >= 200 && code < 300)) {
        return 'Falta a permissão de insights. Reconecte a Meta em Integrações e aceite todas as permissões.';
      }
      if (err.transient)
        return 'A Meta não respondeu agora. Tentaremos de novo mais tarde.';
      return `A Meta recusou a leitura: ${err.message}`.slice(0, 300);
    }
    return 'Não foi possível ler os insights deste perfil.';
  }

  private async assertClient(
    accountId: string,
    clienteId: string,
  ): Promise<void> {
    const client = await this.prisma.client.findFirst({
      where: { id: clienteId, accountId },
      select: { id: true },
    });
    if (!client) throw new NotFoundException('Cliente nao encontrado');
  }
}
