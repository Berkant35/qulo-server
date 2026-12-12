import { CHAT_MEDIA_BUCKET } from "../constants/chat-media.js";

/**
 * `chat-media` herkese açık URL öneki: `<SUPABASE_URL>/storage/v1/object/public/chat-media/`.
 * Sondaki `/` kırpılır (supabase-js adresi aynı şekilde normalize eder; aksi halde `//storage` öneki
 * yüklenen her dosyayı reddederdi). Mesaj doğrulaması ve backoffice görüntüleme aynı öneki kullanır.
 */
export function chatMediaPublicPrefix(supabaseUrl: string): string {
  return `${supabaseUrl.replace(/\/+$/, "")}/storage/v1/object/public/${CHAT_MEDIA_BUCKET}/`;
}

/**
 * `uploadMedia`'nin yazdığı dosya adı (`<zaman damgası>.<uzantı>`): tek yol parçası. Alt klasör, `..`,
 * `%` kodlaması, ters bölü, sorgu dizesi ve parça (`#`) geçmez.
 */
const MEDYA_DOSYA_ADI = /^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;

/**
 * URL bu eşleşmenin klasöründeki tek bir dosyayı mı gösteriyor (`chat-media/<matchId>/<dosya>`)?
 * Yalnız bucket öneki yetmiyordu: herkese açık bucket'ta başka sohbetin dosyası gönderilebiliyordu.
 * `matchId` DB'den gelen eşleşme id'si olmalı (yükleme yolu da onunla kurulur).
 */
export function isMatchMediaUrl(url: string, matchId: string, supabaseUrl: string): boolean {
  const onek = `${chatMediaPublicPrefix(supabaseUrl)}${matchId}/`;
  return url.startsWith(onek) && MEDYA_DOSYA_ADI.test(url.slice(onek.length));
}
