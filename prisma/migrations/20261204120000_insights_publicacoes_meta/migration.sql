-- Insights das publicacoes dos perfis sociais (conta toda do cliente):
-- seguidores no perfil e cache das metricas por publicacao.
-- Gerada com prisma migrate diff (schema HEAD -> schema novo), sem tocar banco.

-- AlterTable
ALTER TABLE "social_profiles" ADD COLUMN     "insights_erro" TEXT,
ADD COLUMN     "insights_sync_em" TIMESTAMP(3),
ADD COLUMN     "seguidores" INTEGER;

-- CreateTable
CREATE TABLE "social_media_insights" (
    "id" TEXT NOT NULL,
    "profile_id" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "tipo" TEXT NOT NULL,
    "midia_tipo" TEXT,
    "legenda" TEXT,
    "thumb_url" TEXT,
    "permalink" TEXT,
    "publicado_em" TIMESTAMP(3) NOT NULL,
    "metricas" JSONB NOT NULL DEFAULT '{}',
    "atualizado_em" TIMESTAMP(3) NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "social_media_insights_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "social_media_insights_profile_id_publicado_em_idx" ON "social_media_insights"("profile_id", "publicado_em");

-- CreateIndex
CREATE UNIQUE INDEX "social_media_insights_profile_id_external_id_key" ON "social_media_insights"("profile_id", "external_id");

-- AddForeignKey
ALTER TABLE "social_media_insights" ADD CONSTRAINT "social_media_insights_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "social_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

