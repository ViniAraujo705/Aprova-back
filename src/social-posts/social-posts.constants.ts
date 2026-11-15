import { SocialFormato, SocialPlataforma } from '@prisma/client';

// Fila BullMQ das publicacoes agendadas. Cada job publica UM
// ScheduledPostTarget (perfil + formato) e usa o id dele como jobId - e isso
// que permite remover/reagendar o job ao editar ou cancelar.
export const SOCIAL_PUBLISH_QUEUE = 'social-publish';
export const PUBLISH_TARGET_JOB = 'publish-target';

export interface PublishTargetJobData {
  targetId: string;
}

// Tentativas por alvo. So erros transitorios (instabilidade/rate limit da
// Meta) sao tentados de novo - erro definitivo (token revogado, video
// recusado) vai direto pra `erro`.
export const PUBLISH_ATTEMPTS = 3;

// Formatos aceitos por rede (validado ao agendar).
export const FORMATOS_POR_PLATAFORMA: Record<
  SocialPlataforma,
  SocialFormato[]
> = {
  instagram: [
    SocialFormato.ig_reels,
    SocialFormato.ig_feed,
    SocialFormato.ig_story,
  ],
  facebook: [SocialFormato.fb_video, SocialFormato.fb_reel],
};

// Legenda do Instagram aceita ate 2.200 caracteres; usamos o mesmo teto
// para tudo (o Facebook aceita mais).
export const LEGENDA_MAX = 2200;

// Ate quando no futuro da pra agendar.
export const AGENDAMENTO_MAX_DIAS = 180;
