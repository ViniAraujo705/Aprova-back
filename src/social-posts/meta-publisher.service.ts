import { Injectable, Logger } from '@nestjs/common';
import { SocialFormato } from '@prisma/client';
import { MetaGraphError, MetaGraphService } from '../meta/meta-graph.service';

export interface PublishInput {
  formato: SocialFormato;
  // Instagram: id do IG User; Facebook: id da Pagina.
  externalId: string;
  pageToken: string;
  videoUrl: string;
  legenda: string;
}

export interface PublishResult {
  externalMediaId: string;
  permalink: string | null;
}

// Container de video do Instagram e processado pela Meta antes de poder ser
// publicado. Videos longos/pesados levam alguns minutos.
const CONTAINER_POLL_MS = 10_000;
const CONTAINER_TIMEOUT_MS = 15 * 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Publica um video numa rede da Meta. So fala com a Graph API: quem decide
 * quando publicar, grava status e trata retry e o SocialPublishProcessor.
 *
 * Instagram (Content Publishing API): cria um container com a URL publica do
 * video, espera a Meta processar (status_code FINISHED) e publica. Todo
 * video de feed via API e Reels; a diferenca entre os formatos e:
 *   - ig_feed: Reels que aparece no feed e na aba Reels (share_to_feed=true)
 *   - ig_reels: so na aba Reels (share_to_feed=false)
 *   - ig_story: Stories (sem legenda)
 *
 * Facebook: fb_video posta o video na Pagina (/videos, a Meta baixa de
 * file_url); fb_reel usa o fluxo de Reels de Pagina (/video_reels em 3
 * fases).
 */
@Injectable()
export class MetaPublisherService {
  private readonly logger = new Logger(MetaPublisherService.name);

  constructor(private readonly graph: MetaGraphService) {}

  async publish(input: PublishInput): Promise<PublishResult> {
    switch (input.formato) {
      case SocialFormato.ig_feed:
      case SocialFormato.ig_reels:
      case SocialFormato.ig_story:
        return this.publishInstagram(input);
      case SocialFormato.fb_video:
        return this.publishFacebookVideo(input);
      case SocialFormato.fb_reel:
        return this.publishFacebookReel(input);
    }
  }

  /* ------------------------------ Instagram ------------------------------ */

  private async publishInstagram(input: PublishInput): Promise<PublishResult> {
    const params: Record<string, string> = {
      video_url: input.videoUrl,
      access_token: input.pageToken,
    };
    if (input.formato === SocialFormato.ig_story) {
      params.media_type = 'STORIES';
    } else {
      params.media_type = 'REELS';
      params.share_to_feed = String(input.formato === SocialFormato.ig_feed);
      if (input.legenda) params.caption = input.legenda;
    }

    const container = await this.graph.post<{ id: string }>(
      `/${input.externalId}/media`,
      params,
    );
    await this.waitContainer(container.id, input.pageToken);

    const media = await this.graph.post<{ id: string }>(
      `/${input.externalId}/media_publish`,
      { creation_id: container.id, access_token: input.pageToken },
    );
    const permalink = await this.safeField(
      media.id,
      'permalink',
      input.pageToken,
    );
    return { externalMediaId: media.id, permalink };
  }

  private async waitContainer(
    containerId: string,
    token: string,
  ): Promise<void> {
    const deadline = Date.now() + CONTAINER_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const res = await this.graph.get<{
        status_code?: string;
        status?: string;
      }>(`/${containerId}`, {
        fields: 'status_code,status',
        access_token: token,
      });
      switch (res.status_code) {
        case 'FINISHED':
        case 'PUBLISHED':
          return;
        case 'ERROR':
        case 'EXPIRED':
          throw new MetaGraphError(
            `O Instagram recusou o vídeo${res.status ? ` (${res.status})` : ''}. Confira formato (MP4/MOV, H.264), proporção e duração.`,
            null,
            null,
            false,
            false,
          );
        default:
          await sleep(CONTAINER_POLL_MS);
      }
    }
    // Timeout nao e definitivo: a Meta pode so estar lenta.
    throw new MetaGraphError(
      'O Instagram demorou demais para processar o vídeo.',
      null,
      null,
      true,
      false,
    );
  }

  /* ------------------------------ Facebook ------------------------------- */

  private async publishFacebookVideo(
    input: PublishInput,
  ): Promise<PublishResult> {
    const params: Record<string, string> = {
      file_url: input.videoUrl,
      access_token: input.pageToken,
    };
    if (input.legenda) params.description = input.legenda;
    const video = await this.graph.post<{ id: string }>(
      `/${input.externalId}/videos`,
      params,
    );
    const permalink = await this.safeField(
      video.id,
      'permalink_url',
      input.pageToken,
    );
    return {
      externalMediaId: video.id,
      permalink: this.absoluteFacebookUrl(permalink),
    };
  }

  private async publishFacebookReel(
    input: PublishInput,
  ): Promise<PublishResult> {
    const start = await this.graph.post<{
      video_id: string;
      upload_url: string;
    }>(`/${input.externalId}/video_reels`, {
      upload_phase: 'start',
      access_token: input.pageToken,
    });
    // Upload "hospedado": a Meta baixa o arquivo de file_url.
    await this.graph.fetchJson(start.upload_url, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${input.pageToken}`,
        file_url: input.videoUrl,
      },
    });
    const finish: Record<string, string> = {
      upload_phase: 'finish',
      video_id: start.video_id,
      video_state: 'PUBLISHED',
      access_token: input.pageToken,
    };
    if (input.legenda) finish.description = input.legenda;
    await this.graph.post(`/${input.externalId}/video_reels`, finish);
    const permalink = await this.safeField(
      start.video_id,
      'permalink_url',
      input.pageToken,
    );
    return {
      externalMediaId: start.video_id,
      permalink: this.absoluteFacebookUrl(permalink),
    };
  }

  /* ------------------------------- helpers ------------------------------- */

  /**
   * Busca um campo do objeto publicado (permalink). Ja publicou - falhar
   * aqui NAO pode marcar a publicacao como erro (senao o retry publicaria
   * de novo).
   */
  private async safeField(
    id: string,
    field: string,
    token: string,
  ): Promise<string | null> {
    try {
      const res = await this.graph.get<Record<string, string | undefined>>(
        `/${id}`,
        { fields: field, access_token: token },
      );
      return res[field] ?? null;
    } catch (err) {
      this.logger.warn(
        `Publicado (${id}), mas sem ${field}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  private absoluteFacebookUrl(url: string | null): string | null {
    if (!url) return null;
    return url.startsWith('http') ? url : `https://www.facebook.com${url}`;
  }
}
