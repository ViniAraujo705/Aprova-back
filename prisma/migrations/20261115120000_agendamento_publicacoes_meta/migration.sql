-- Agendamento de publicacoes via Meta (Instagram + Facebook): conexao da
-- agencia, perfis sociais, publicacoes agendadas e alvos por rede.
-- Gerada com prisma migrate diff (schema HEAD -> schema novo), sem tocar banco.

-- CreateEnum
CREATE TYPE "SocialPlataforma" AS ENUM ('facebook', 'instagram');

-- CreateEnum
CREATE TYPE "SocialFormato" AS ENUM ('ig_reels', 'ig_feed', 'ig_story', 'fb_video', 'fb_reel');

-- CreateEnum
CREATE TYPE "SocialPostStatus" AS ENUM ('agendado', 'publicando', 'publicado', 'parcial', 'erro', 'cancelado');

-- AlterEnum


ALTER TYPE "NotificationType" ADD VALUE 'publicacao_ok';
ALTER TYPE "NotificationType" ADD VALUE 'publicacao_erro';

-- CreateTable
CREATE TABLE "meta_connections" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "fb_user_id" TEXT NOT NULL,
    "fb_user_name" TEXT,
    "user_token_enc" TEXT NOT NULL,
    "user_token_expira_em" TIMESTAMP(3),
    "conectado_por_id" TEXT,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "meta_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "social_profiles" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "connection_id" TEXT,
    "plataforma" "SocialPlataforma" NOT NULL,
    "external_id" TEXT NOT NULL,
    "page_id" TEXT,
    "nome" TEXT NOT NULL,
    "username" TEXT,
    "foto_url" TEXT,
    "page_token_enc" TEXT,
    "cliente_id" TEXT,
    "ativo" BOOLEAN NOT NULL DEFAULT true,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "social_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scheduled_posts" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "video_id" TEXT NOT NULL,
    "cliente_id" TEXT,
    "criado_por_id" TEXT,
    "legenda" TEXT NOT NULL DEFAULT '',
    "agendado_para" TIMESTAMP(3) NOT NULL,
    "status" "SocialPostStatus" NOT NULL DEFAULT 'agendado',
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scheduled_posts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scheduled_post_targets" (
    "id" TEXT NOT NULL,
    "post_id" TEXT NOT NULL,
    "profile_id" TEXT NOT NULL,
    "formato" "SocialFormato" NOT NULL,
    "status" "SocialPostStatus" NOT NULL DEFAULT 'agendado',
    "external_media_id" TEXT,
    "permalink" TEXT,
    "erro" TEXT,
    "tentativas" INTEGER NOT NULL DEFAULT 0,
    "publicado_em" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scheduled_post_targets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "meta_connections_account_id_key" ON "meta_connections"("account_id");

-- CreateIndex
CREATE INDEX "meta_connections_fb_user_id_idx" ON "meta_connections"("fb_user_id");

-- CreateIndex
CREATE INDEX "social_profiles_cliente_id_idx" ON "social_profiles"("cliente_id");

-- CreateIndex
CREATE UNIQUE INDEX "social_profiles_account_id_plataforma_external_id_key" ON "social_profiles"("account_id", "plataforma", "external_id");

-- CreateIndex
CREATE INDEX "scheduled_posts_account_id_agendado_para_idx" ON "scheduled_posts"("account_id", "agendado_para");

-- CreateIndex
CREATE INDEX "scheduled_posts_video_id_idx" ON "scheduled_posts"("video_id");

-- CreateIndex
CREATE INDEX "scheduled_posts_cliente_id_idx" ON "scheduled_posts"("cliente_id");

-- CreateIndex
CREATE INDEX "scheduled_post_targets_status_idx" ON "scheduled_post_targets"("status");

-- CreateIndex
CREATE UNIQUE INDEX "scheduled_post_targets_post_id_profile_id_formato_key" ON "scheduled_post_targets"("post_id", "profile_id", "formato");

-- AddForeignKey
ALTER TABLE "meta_connections" ADD CONSTRAINT "meta_connections_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meta_connections" ADD CONSTRAINT "meta_connections_conectado_por_id_fkey" FOREIGN KEY ("conectado_por_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "social_profiles" ADD CONSTRAINT "social_profiles_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "social_profiles" ADD CONSTRAINT "social_profiles_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "meta_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "social_profiles" ADD CONSTRAINT "social_profiles_cliente_id_fkey" FOREIGN KEY ("cliente_id") REFERENCES "clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scheduled_posts" ADD CONSTRAINT "scheduled_posts_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scheduled_posts" ADD CONSTRAINT "scheduled_posts_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scheduled_posts" ADD CONSTRAINT "scheduled_posts_cliente_id_fkey" FOREIGN KEY ("cliente_id") REFERENCES "clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scheduled_posts" ADD CONSTRAINT "scheduled_posts_criado_por_id_fkey" FOREIGN KEY ("criado_por_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scheduled_post_targets" ADD CONSTRAINT "scheduled_post_targets_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "scheduled_posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scheduled_post_targets" ADD CONSTRAINT "scheduled_post_targets_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "social_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

