import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Permissoes pedidas no Facebook Login. Cobrem: listar as Paginas que o
 * usuario administra (pages_show_list), publicar video nelas
 * (pages_manage_posts + pages_read_engagement) e publicar no Instagram
 * profissional ligado a cada Pagina (instagram_basic +
 * instagram_content_publish). business_management e necessario quando as
 * Paginas pertencem a um Business Manager (caso comum em agencia).
 * instagram_manage_insights + read_insights liberam as metricas das
 * publicacoes e dos perfis (src/social-insights).
 *
 * Cada uma precisa passar pelo App Review da Meta antes de funcionar para
 * usuarios sem papel no app.
 */
export const META_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'instagram_basic',
  'instagram_content_publish',
  'business_management',
  'instagram_manage_insights',
  'read_insights',
];

const DEFAULT_GRAPH_VERSION = 'v23.0';

export interface MetaPage {
  id: string;
  name: string;
  accessToken: string;
  pictureUrl: string | null;
  instagram: {
    id: string;
    username: string | null;
    name: string | null;
    pictureUrl: string | null;
  } | null;
}

interface RawPage {
  id: string;
  name: string;
  access_token: string;
  picture?: { data?: { url?: string } };
  instagram_business_account?: {
    id: string;
    username?: string;
    name?: string;
    profile_picture_url?: string;
  };
}

/**
 * Erro devolvido pela Graph API. `transient` diferencia falhas que valem
 * nova tentativa (instabilidade, rate limit) de falhas definitivas (token
 * revogado, permissao faltando, midia invalida).
 */
export class MetaGraphError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly subcode: number | null,
    readonly transient: boolean,
    readonly tokenInvalid: boolean,
  ) {
    super(message);
    this.name = 'MetaGraphError';
  }
}

/**
 * Cliente REST fino da Graph API (Facebook + Instagram), sem SDK - so fetch,
 * no mesmo estilo do GoogleCalendarOAuthService. Versao da API configuravel
 * por META_GRAPH_VERSION.
 */
@Injectable()
export class MetaGraphService {
  private readonly logger = new Logger(MetaGraphService.name);
  readonly appId: string;
  private readonly appSecret: string;
  private readonly redirectUri: string;
  private readonly version: string;
  // Facebook Login for Business: com um "configuration" criado no painel da
  // Meta, o dialogo usa config_id em vez de scope. Opcional.
  private readonly loginConfigId: string;

  constructor(config: ConfigService) {
    this.appId = config.get<string>('META_APP_ID') ?? '';
    this.appSecret = config.get<string>('META_APP_SECRET') ?? '';
    this.redirectUri = config.get<string>('META_REDIRECT_URI') ?? '';
    this.version =
      config.get<string>('META_GRAPH_VERSION') || DEFAULT_GRAPH_VERSION;
    this.loginConfigId = config.get<string>('META_LOGIN_CONFIG_ID') ?? '';
  }

  get configured(): boolean {
    return !!(this.appId && this.appSecret && this.redirectUri);
  }

  private get base(): string {
    return `https://graph.facebook.com/${this.version}`;
  }

  generateAuthUrl(state: string): string {
    const params = new URLSearchParams({
      client_id: this.appId,
      redirect_uri: this.redirectUri,
      state,
      response_type: 'code',
    });
    if (this.loginConfigId) {
      params.set('config_id', this.loginConfigId);
    } else {
      params.set('scope', META_SCOPES.join(','));
    }
    return `https://www.facebook.com/${this.version}/dialog/oauth?${params.toString()}`;
  }

  /**
   * Troca o `code` do callback pelo token de usuario e, em seguida, por um
   * token long-lived (~60 dias). Os page tokens obtidos a partir de um token
   * long-lived nao expiram.
   */
  async exchangeCode(
    code: string,
  ): Promise<{ accessToken: string; expiresAt: Date | null }> {
    const short = await this.get<{ access_token: string }>(
      '/oauth/access_token',
      {
        client_id: this.appId,
        client_secret: this.appSecret,
        redirect_uri: this.redirectUri,
        code,
      },
    );
    const long = await this.get<{ access_token: string; expires_in?: number }>(
      '/oauth/access_token',
      {
        grant_type: 'fb_exchange_token',
        client_id: this.appId,
        client_secret: this.appSecret,
        fb_exchange_token: short.access_token,
      },
    );
    return {
      accessToken: long.access_token,
      expiresAt: long.expires_in
        ? new Date(Date.now() + long.expires_in * 1000)
        : null,
    };
  }

  async getMe(
    accessToken: string,
  ): Promise<{ id: string; name: string | null }> {
    const me = await this.get<{ id: string; name?: string }>('/me', {
      fields: 'id,name',
      access_token: accessToken,
    });
    return { id: me.id, name: me.name ?? null };
  }

  /** Paginas que o usuario administra, com o Instagram profissional ligado a cada uma. */
  async listPages(userAccessToken: string): Promise<MetaPage[]> {
    const pages: MetaPage[] = [];
    let next: string | null = this.url('/me/accounts', {
      fields:
        'id,name,access_token,picture{url},instagram_business_account{id,username,name,profile_picture_url}',
      limit: '100',
      access_token: userAccessToken,
    });
    // Teto de seguranca contra paginacao infinita.
    for (let i = 0; next && i < 20; i++) {
      const res: { data?: RawPage[]; paging?: { next?: string } } =
        await this.fetchJson(next, { method: 'GET' });
      for (const raw of res.data ?? []) {
        const ig = raw.instagram_business_account;
        pages.push({
          id: raw.id,
          name: raw.name,
          accessToken: raw.access_token,
          pictureUrl: raw.picture?.data?.url ?? null,
          instagram: ig
            ? {
                id: ig.id,
                username: ig.username ?? null,
                name: ig.name ?? null,
                pictureUrl: ig.profile_picture_url ?? null,
              }
            : null,
        });
      }
      next = res.paging?.next ?? null;
    }
    return pages;
  }

  /** Revoga todas as permissoes do app para o usuario. Falha e ignorada. */
  async revoke(userAccessToken: string): Promise<void> {
    try {
      await this.fetchJson(
        this.url('/me/permissions', { access_token: userAccessToken }),
        { method: 'DELETE' },
      );
    } catch (err) {
      this.logger.warn(
        `Falha ao revogar permissoes na Meta (ignorado): ${(err as Error).message}`,
      );
    }
  }

  /**
   * Valida o `signed_request` que a Meta envia nos callbacks de
   * desautorizacao e de exclusao de dados (HMAC-SHA256 com o app secret).
   * Retorna o payload ou null se a assinatura nao bater.
   */
  parseSignedRequest(signedRequest: string): { user_id?: string } | null {
    if (!this.appSecret || !signedRequest?.includes('.')) return null;
    const [encodedSig, payload] = signedRequest.split('.', 2);
    const expected = createHmac('sha256', this.appSecret)
      .update(payload)
      .digest();
    const received = Buffer.from(encodedSig, 'base64url');
    if (
      received.length !== expected.length ||
      !timingSafeEqual(received, expected)
    ) {
      return null;
    }
    try {
      return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        user_id?: string;
      };
    } catch {
      return null;
    }
  }

  /* ----------------------------- baixo nivel ----------------------------- */

  url(path: string, params: Record<string, string>): string {
    return `${this.base}${path}?${new URLSearchParams(params).toString()}`;
  }

  async get<T>(path: string, params: Record<string, string>): Promise<T> {
    return this.fetchJson<T>(this.url(path, params), { method: 'GET' });
  }

  async post<T>(path: string, params: Record<string, string>): Promise<T> {
    return this.fetchJson<T>(`${this.base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });
  }

  async fetchJson<T>(url: string, init: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (err) {
      throw new MetaGraphError(
        `Sem resposta da Meta: ${(err as Error).message}`,
        null,
        null,
        true,
        false,
      );
    }
    const json = (await res.json().catch(() => undefined)) as
      | (T & {
          error?: {
            message?: string;
            code?: number;
            error_subcode?: number;
            error_user_msg?: string;
            is_transient?: boolean;
          };
        })
      | undefined;
    if (!res.ok || json?.error) {
      const error = json?.error;
      const code = error?.code ?? null;
      const subcode = error?.error_subcode ?? null;
      // 190 = token invalido/expirado/revogado; 102 = sessao invalida.
      const tokenInvalid = code === 190 || code === 102;
      // 1, 2 = erro temporario da API; 4, 17, 32, 613 = rate limit.
      const transient =
        !!error?.is_transient ||
        res.status >= 500 ||
        [1, 2, 4, 17, 32, 613].includes(code ?? -1);
      throw new MetaGraphError(
        error?.error_user_msg || error?.message || `HTTP ${res.status}`,
        code,
        subcode,
        transient,
        tokenInvalid,
      );
    }
    if (json === undefined) {
      throw new BadGatewayException('Resposta vazia da Meta');
    }
    return json;
  }
}
