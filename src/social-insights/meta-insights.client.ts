import { Injectable, Logger } from '@nestjs/common';
import { MetaGraphError, MetaGraphService } from '../meta/meta-graph.service';

/** Metricas normalizadas (mesmas chaves para Instagram e Facebook). */
export interface Metricas {
  views?: number;
  alcance?: number;
  curtidas?: number;
  comentarios?: number;
  compartilhamentos?: number;
  salvamentos?: number;
  interacoes?: number;
  cliques?: number;
  // Tempo medio assistido do Reels, em milissegundos.
  tempoMedioMs?: number;
}

export interface MidiaComInsights {
  externalId: string;
  tipo: string;
  midiaTipo: string | null;
  legenda: string | null;
  thumbUrl: string | null;
  permalink: string | null;
  publicadoEm: Date;
  metricas: Metricas;
}

interface InsightValue {
  name: string;
  values?: { value?: unknown }[];
  total_value?: { value?: unknown };
}

interface RawIgMedia {
  id: string;
  caption?: string;
  media_type?: string;
  media_product_type?: string;
  thumbnail_url?: string;
  media_url?: string;
  permalink?: string;
  timestamp: string;
  like_count?: number;
  comments_count?: number;
}

interface RawFbPost {
  id: string;
  message?: string;
  created_time: string;
  permalink_url?: string;
  full_picture?: string;
  status_type?: string;
  shares?: { count?: number };
  reactions?: { summary?: { total_count?: number } };
  comments?: { summary?: { total_count?: number } };
}

// Nome da Graph API -> chave normalizada.
const IG_METRICS: Record<string, keyof Metricas> = {
  views: 'views',
  reach: 'alcance',
  likes: 'curtidas',
  comments: 'comentarios',
  shares: 'compartilhamentos',
  saved: 'salvamentos',
  total_interactions: 'interacoes',
};
const IG_REELS_METRICS: Record<string, keyof Metricas> = {
  ...IG_METRICS,
  ig_reels_avg_watch_time: 'tempoMedioMs',
};
// A Meta vem trocando as metricas de Pagina (impressions -> views); pede as
// duas geracoes e fica com o que existir. post_media_view tem prioridade
// sobre post_video_views (ordem importa: a primeira que vier ganha).
const FB_METRICS: Record<string, keyof Metricas> = {
  post_media_view: 'views',
  post_video_views: 'views',
  post_impressions_unique: 'alcance',
  post_clicks: 'cliques',
};

// Teto de publicacoes por perfil a cada sincronizacao (1 chamada de
// insights por publicacao).
const MAX_MIDIAS = 60;

/**
 * Leitura de insights na Graph API. Tolerante a metricas descontinuadas ou
 * que nao se aplicam a um tipo de midia: se o pedido em lote falha com erro
 * de parametro, refaz metrica por metrica e lembra (por processo) quais nao
 * existem, para nao repetir o custo nas proximas midias.
 */
@Injectable()
export class MetaInsightsClient {
  private readonly logger = new Logger(MetaInsightsClient.name);
  private readonly unsupported = new Set<string>();

  constructor(private readonly graph: MetaGraphService) {}

  async instagramSeguidores(
    igId: string,
    token: string,
  ): Promise<number | null> {
    const res = await this.graph.get<{ followers_count?: number }>(`/${igId}`, {
      fields: 'followers_count',
      access_token: token,
    });
    return res.followers_count ?? null;
  }

  async facebookSeguidores(
    pageId: string,
    token: string,
  ): Promise<number | null> {
    const res = await this.graph.get<{
      followers_count?: number;
      fan_count?: number;
    }>(`/${pageId}`, {
      fields: 'followers_count,fan_count',
      access_token: token,
    });
    return res.followers_count ?? res.fan_count ?? null;
  }

  async instagramMidias(
    igId: string,
    token: string,
    desde: Date,
  ): Promise<MidiaComInsights[]> {
    const raws = await this.paginate<RawIgMedia>(
      this.graph.url(`/${igId}/media`, {
        fields:
          'id,caption,media_type,media_product_type,thumbnail_url,media_url,permalink,timestamp,like_count,comments_count',
        since: String(Math.floor(desde.getTime() / 1000)),
        limit: '50',
        access_token: token,
      }),
      desde,
      (raw) => raw.timestamp,
    );

    const out: MidiaComInsights[] = [];
    for (const raw of raws) {
      const tipo = raw.media_product_type ?? 'FEED';
      const metrics = tipo === 'REELS' ? IG_REELS_METRICS : IG_METRICS;
      const metricas = await this.insights(
        raw.id,
        token,
        `ig:${tipo}`,
        metrics,
      );
      // Sem permissao de insights a midia ainda traz curtidas/comentarios.
      metricas.curtidas ??= raw.like_count;
      metricas.comentarios ??= raw.comments_count;
      out.push({
        externalId: raw.id,
        tipo,
        midiaTipo: raw.media_type ?? null,
        legenda: raw.caption ?? null,
        thumbUrl:
          raw.thumbnail_url ??
          (raw.media_type === 'VIDEO' ? null : (raw.media_url ?? null)),
        permalink: raw.permalink ?? null,
        publicadoEm: new Date(raw.timestamp),
        metricas,
      });
    }
    return out;
  }

  async facebookPosts(
    pageId: string,
    token: string,
    desde: Date,
  ): Promise<MidiaComInsights[]> {
    const raws = await this.paginate<RawFbPost>(
      this.graph.url(`/${pageId}/published_posts`, {
        fields:
          'id,message,created_time,permalink_url,full_picture,status_type,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)',
        since: String(Math.floor(desde.getTime() / 1000)),
        limit: '50',
        access_token: token,
      }),
      desde,
      (raw) => raw.created_time,
    );

    const out: MidiaComInsights[] = [];
    for (const raw of raws) {
      const metricas = await this.insights(
        raw.id,
        token,
        'fb:post',
        FB_METRICS,
      );
      metricas.curtidas ??= raw.reactions?.summary?.total_count;
      metricas.comentarios ??= raw.comments?.summary?.total_count;
      metricas.compartilhamentos ??= raw.shares?.count ?? 0;
      out.push({
        externalId: raw.id,
        tipo: 'post',
        midiaTipo: raw.status_type ?? null,
        legenda: raw.message ?? null,
        thumbUrl: raw.full_picture ?? null,
        permalink: raw.permalink_url ?? null,
        publicadoEm: new Date(raw.created_time),
        metricas,
      });
    }
    return out;
  }

  /* ------------------------------ internos ------------------------------ */

  private async paginate<T>(
    first: string,
    desde: Date,
    dateOf: (raw: T) => string,
  ): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = first;
    for (let i = 0; next && i < 10 && out.length < MAX_MIDIAS; i++) {
      const res: { data?: T[]; paging?: { next?: string } } =
        await this.graph.fetchJson(next, { method: 'GET' });
      let passou = false;
      for (const raw of res.data ?? []) {
        if (new Date(dateOf(raw)) < desde) {
          passou = true;
          continue;
        }
        out.push(raw);
      }
      // Listas vem da mais nova pra mais antiga: passou do periodo, para.
      next = passou ? null : (res.paging?.next ?? null);
    }
    return out.slice(0, MAX_MIDIAS);
  }

  private async insights(
    mediaId: string,
    token: string,
    kind: string,
    metrics: Record<string, keyof Metricas>,
  ): Promise<Metricas> {
    const names = Object.keys(metrics).filter(
      (m) => !this.unsupported.has(`${kind}:${m}`),
    );
    if (names.length === 0) return {};
    try {
      return this.normalize(
        await this.fetchInsights(mediaId, token, names),
        metrics,
      );
    } catch (err) {
      if (!(err instanceof MetaGraphError) || err.tokenInvalid || err.transient)
        throw err;
      // Permissao de insights faltando: nao adianta tentar uma por uma.
      const code = err.code ?? 0;
      if (code === 10 || (code >= 200 && code < 300)) throw err;
    }
    const data: InsightValue[] = [];
    for (const name of names) {
      try {
        data.push(...(await this.fetchInsights(mediaId, token, [name])));
      } catch (err) {
        if (
          !(err instanceof MetaGraphError) ||
          err.tokenInvalid ||
          err.transient
        )
          throw err;
        // Metrica que nao existe para esse tipo: guarda para pular depois.
        // Midia muito nova/antiga tambem cai aqui (code 100 sem subcode
        // especifico); nesse caso so perde a metrica desta midia.
        if (err.code === 100) this.unsupported.add(`${kind}:${name}`);
        this.logger.debug(
          `Metrica ${name} indisponivel (${kind}): ${err.message}`,
        );
      }
    }
    return this.normalize(data, metrics);
  }

  private async fetchInsights(
    mediaId: string,
    token: string,
    names: string[],
  ): Promise<InsightValue[]> {
    const res = await this.graph.get<{ data?: InsightValue[] }>(
      `/${mediaId}/insights`,
      {
        metric: names.join(','),
        access_token: token,
      },
    );
    return res.data ?? [];
  }

  private normalize(
    data: InsightValue[],
    metrics: Record<string, keyof Metricas>,
  ): Metricas {
    const byName = new Map(data.map((d) => [d.name, d]));
    const out: Metricas = {};
    for (const [name, key] of Object.entries(metrics)) {
      if (out[key] !== undefined) continue;
      const item = byName.get(name);
      if (!item) continue;
      const value = toNumber(
        item.total_value?.value ?? item.values?.[0]?.value,
      );
      if (value !== null) out[key] = value;
    }
    return out;
  }
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  // Algumas metricas vem como mapa ({ like: 3, love: 1 }): soma.
  if (value && typeof value === 'object') {
    const nums = Object.values(value as Record<string, unknown>).filter(
      (v): v is number => typeof v === 'number',
    );
    return nums.length ? nums.reduce((a, b) => a + b, 0) : null;
  }
  return null;
}
