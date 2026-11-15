import { SocialPostStatus } from '@prisma/client';

/**
 * Status agregado de um ScheduledPost a partir dos alvos:
 * - todos cancelados -> cancelado (cancelados nao contam nos outros casos)
 * - algum publicando -> publicando
 * - algum agendado -> agendado
 * - todos publicados -> publicado; todos com erro -> erro; mistura -> parcial
 */
export function aggregateStatus(
  statuses: SocialPostStatus[],
): SocialPostStatus {
  const live = statuses.filter((s) => s !== SocialPostStatus.cancelado);
  if (live.length === 0) return SocialPostStatus.cancelado;
  if (live.includes(SocialPostStatus.publicando))
    return SocialPostStatus.publicando;
  if (live.includes(SocialPostStatus.agendado))
    return SocialPostStatus.agendado;
  if (live.every((s) => s === SocialPostStatus.publicado))
    return SocialPostStatus.publicado;
  if (live.every((s) => s === SocialPostStatus.erro))
    return SocialPostStatus.erro;
  return SocialPostStatus.parcial;
}
