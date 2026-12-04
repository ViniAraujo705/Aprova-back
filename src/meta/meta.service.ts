import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SocialPlataforma, SocialPostStatus } from '@prisma/client';
import { aggregateStatus } from '../social-posts/social-posts.status';
import { randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { decryptSecret, encryptSecret } from '../common/crypto.util';
import { MetaGraphService } from './meta-graph.service';

export interface SocialProfileView {
  id: string;
  plataforma: SocialPlataforma;
  externalId: string;
  nome: string;
  username: string | null;
  fotoUrl: string | null;
  ativo: boolean;
  cliente: { id: string; nome: string } | null;
}

export interface MetaStatusView {
  configured: boolean;
  connected: boolean;
  fbUserName: string | null;
  conectadoEm: string | null;
  // Token de usuario expira em ~60 dias: perto disso, a re-sincronizacao de
  // perfis para de funcionar (a publicacao continua, via page token).
  userTokenExpiraEm: string | null;
  profiles: SocialProfileView[];
}

/**
 * Conexao da agencia com a Meta e os perfis (Paginas do Facebook +
 * Instagram profissionais) disponiveis para publicar. A publicacao em si
 * fica em src/social-posts (fase seguinte).
 */
@Injectable()
export class MetaService {
  private readonly logger = new Logger(MetaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: MetaGraphService,
  ) {}

  assertConfigured(): void {
    if (!this.graph.configured) {
      throw new ServiceUnavailableException(
        'Integracao com a Meta ainda nao configurada no servidor (META_APP_ID/META_APP_SECRET/META_REDIRECT_URI).',
      );
    }
  }

  generateAuthUrl(state: string): string {
    this.assertConfigured();
    return this.graph.generateAuthUrl(state);
  }

  /** Conclui o OAuth: salva a conexao da conta e sincroniza os perfis. */
  async connect(
    accountId: string,
    userId: string,
    code: string,
  ): Promise<void> {
    const { accessToken, expiresAt } = await this.graph.exchangeCode(code);
    const me = await this.graph.getMe(accessToken);
    await this.prisma.metaConnection.upsert({
      where: { accountId },
      create: {
        accountId,
        fbUserId: me.id,
        fbUserName: me.name,
        userTokenEnc: encryptSecret(accessToken),
        userTokenExpiraEm: expiresAt,
        conectadoPorId: userId,
      },
      update: {
        fbUserId: me.id,
        fbUserName: me.name,
        userTokenEnc: encryptSecret(accessToken),
        userTokenExpiraEm: expiresAt,
        conectadoPorId: userId,
      },
    });
    await this.syncProfiles(accountId);
  }

  /**
   * Atualiza os perfis a partir das Paginas que o usuario conectado
   * administra. Perfis que sumiram ficam inativos (nao sao apagados, para
   * nao quebrar o historico de publicacoes); o vinculo com cliente e
   * preservado.
   */
  async syncProfiles(accountId: string): Promise<SocialProfileView[]> {
    const connection = await this.prisma.metaConnection.findUnique({
      where: { accountId },
    });
    if (!connection) {
      throw new NotFoundException('Conta da Meta nao conectada');
    }
    const pages = await this.graph.listPages(
      decryptSecret(connection.userTokenEnc),
    );

    const seen: { plataforma: SocialPlataforma; externalId: string }[] = [];
    for (const page of pages) {
      const pageTokenEnc = encryptSecret(page.accessToken);
      await this.upsertProfile(accountId, connection.id, {
        plataforma: SocialPlataforma.facebook,
        externalId: page.id,
        pageId: page.id,
        nome: page.name,
        username: null,
        fotoUrl: page.pictureUrl,
        pageTokenEnc,
      });
      seen.push({ plataforma: SocialPlataforma.facebook, externalId: page.id });

      if (page.instagram) {
        await this.upsertProfile(accountId, connection.id, {
          plataforma: SocialPlataforma.instagram,
          externalId: page.instagram.id,
          pageId: page.id,
          nome: page.instagram.name || page.instagram.username || page.name,
          username: page.instagram.username,
          fotoUrl: page.instagram.pictureUrl,
          pageTokenEnc,
        });
        seen.push({
          plataforma: SocialPlataforma.instagram,
          externalId: page.instagram.id,
        });
      }
    }

    const existing = await this.prisma.socialProfile.findMany({
      where: { accountId, ativo: true },
      select: { id: true, plataforma: true, externalId: true },
    });
    const missing = existing.filter(
      (profile) =>
        !seen.some(
          (s) =>
            s.plataforma === profile.plataforma &&
            s.externalId === profile.externalId,
        ),
    );
    if (missing.length > 0) {
      await this.prisma.socialProfile.updateMany({
        where: { id: { in: missing.map((p) => p.id) } },
        data: { ativo: false, pageTokenEnc: null },
      });
    }

    return this.listProfiles(accountId);
  }

  private async upsertProfile(
    accountId: string,
    connectionId: string,
    data: {
      plataforma: SocialPlataforma;
      externalId: string;
      pageId: string;
      nome: string;
      username: string | null;
      fotoUrl: string | null;
      pageTokenEnc: string;
    },
  ): Promise<void> {
    await this.prisma.socialProfile.upsert({
      where: {
        accountId_plataforma_externalId: {
          accountId,
          plataforma: data.plataforma,
          externalId: data.externalId,
        },
      },
      create: { accountId, connectionId, ativo: true, ...data },
      update: { connectionId, ativo: true, ...data },
    });
  }

  async listProfiles(accountId: string): Promise<SocialProfileView[]> {
    const profiles = await this.prisma.socialProfile.findMany({
      where: { accountId },
      orderBy: [{ ativo: 'desc' }, { nome: 'asc' }],
      include: { cliente: { select: { id: true, nome: true } } },
    });
    return profiles.map((profile) => ({
      id: profile.id,
      plataforma: profile.plataforma,
      externalId: profile.externalId,
      nome: profile.nome,
      username: profile.username,
      fotoUrl: profile.fotoUrl,
      ativo: profile.ativo,
      cliente: profile.cliente,
    }));
  }

  async status(accountId: string): Promise<MetaStatusView> {
    const connection = await this.prisma.metaConnection.findUnique({
      where: { accountId },
      select: { fbUserName: true, criadoEm: true, userTokenExpiraEm: true },
    });
    return {
      configured: this.graph.configured,
      connected: !!connection,
      fbUserName: connection?.fbUserName ?? null,
      conectadoEm: connection?.criadoEm.toISOString() ?? null,
      userTokenExpiraEm: connection?.userTokenExpiraEm?.toISOString() ?? null,
      profiles: connection ? await this.listProfiles(accountId) : [],
    };
  }

  /** Vincula (ou desvincula, com null) um perfil a um cliente da agencia. */
  async linkProfile(
    accountId: string,
    profileId: string,
    clienteId: string | null,
  ): Promise<SocialProfileView> {
    const profile = await this.prisma.socialProfile.findFirst({
      where: { id: profileId, accountId },
      select: { id: true },
    });
    if (!profile) throw new NotFoundException('Perfil nao encontrado');
    if (clienteId) {
      const client = await this.prisma.client.findFirst({
        where: { id: clienteId, accountId },
        select: { id: true },
      });
      if (!client) throw new NotFoundException('Cliente nao encontrado');
    }
    await this.prisma.socialProfile.update({
      where: { id: profileId },
      data: { clienteId },
    });
    const profiles = await this.listProfiles(accountId);
    return profiles.find((p) => p.id === profileId)!;
  }

  /**
   * Desconecta a conta: revoga na Meta, apaga a conexao e os tokens dos
   * perfis. Os perfis ficam (inativos) para o historico de publicacoes.
   */
  async disconnect(accountId: string): Promise<void> {
    const connection = await this.prisma.metaConnection.findUnique({
      where: { accountId },
    });
    if (!connection) return;
    try {
      await this.graph.revoke(decryptSecret(connection.userTokenEnc));
    } catch (err) {
      this.logger.warn(
        `Nao foi possivel decifrar o token ao desconectar: ${(err as Error).message}`,
      );
    }
    await this.removeConnections({ id: connection.id });
  }

  /**
   * Callback de desautorizacao / exclusao de dados da Meta: o usuario do
   * Facebook removeu o app. Apaga as conexoes e os tokens ligados a ele.
   */
  async forgetFacebookUser(fbUserId: string): Promise<number> {
    return this.removeConnections({ fbUserId });
  }

  private async removeConnections(where: {
    id?: string;
    fbUserId?: string;
  }): Promise<number> {
    const connections = await this.prisma.metaConnection.findMany({
      where,
      select: { id: true },
    });
    const ids = connections.map((c) => c.id);
    if (ids.length === 0) return 0;
    // Publicacoes que ainda nao sairam nesses perfis nao tem mais como sair:
    // cancela ja (em vez de deixar falhar no horario). O processor ignora
    // alvo cancelado, entao o job que sobrar no Redis nao faz nada.
    const pending = await this.prisma.scheduledPostTarget.findMany({
      where: {
        status: SocialPostStatus.agendado,
        profile: { connectionId: { in: ids } },
      },
      select: { id: true, postId: true },
    });
    await this.prisma.$transaction([
      this.prisma.scheduledPostTarget.updateMany({
        where: {
          id: { in: pending.map((t) => t.id) },
          status: SocialPostStatus.agendado,
        },
        data: { status: SocialPostStatus.cancelado },
      }),
      // Insights em cache sao dados lidos com o token revogado: saem junto
      // (exigencia do callback de exclusao de dados da Meta).
      this.prisma.socialMediaInsight.deleteMany({
        where: { profile: { connectionId: { in: ids } } },
      }),
      // Perfis ficam (historico das publicacoes aponta pra eles), mas sem
      // token nem foto.
      this.prisma.socialProfile.updateMany({
        where: { connectionId: { in: ids } },
        data: {
          ativo: false,
          pageTokenEnc: null,
          fotoUrl: null,
          seguidores: null,
          insightsErro: null,
        },
      }),
      this.prisma.metaConnection.deleteMany({ where: { id: { in: ids } } }),
    ]);
    for (const postId of new Set(pending.map((t) => t.postId))) {
      const targets = await this.prisma.scheduledPostTarget.findMany({
        where: { postId },
        select: { status: true },
      });
      await this.prisma.scheduledPost.update({
        where: { id: postId },
        data: { status: aggregateStatus(targets.map((t) => t.status)) },
      });
    }
    return ids.length;
  }

  newConfirmationCode(): string {
    return randomBytes(8).toString('hex');
  }
}
