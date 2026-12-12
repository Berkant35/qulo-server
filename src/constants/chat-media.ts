/**
 * Sohbet medyası (`chat-media` bucket) sınırları — tek kaynak: bucket tanımı (config/supabase) ve
 * yükleme ucunun multer süzgeci (routes/chat.routes) buradan okur. Uç bucket'ın reddedeceği bir türü
 * kabul ederse istek depoda düşer ve kullanıcı 500 görür (eski `audio/mp3` uyumsuzluğu).
 * Mobil sesi `audio/m4a`, görseli jpeg/png yollar; görsel depoya JPEG'e normalize edilip yazılır.
 */
export const CHAT_MEDIA_BUCKET = "chat-media";
export const CHAT_MEDIA_MAX_BYTES = 10 * 1024 * 1024;
export const CHAT_MEDIA_MIME_TYPES: readonly string[] = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "audio/mp4",
  "audio/m4a",
  "audio/mpeg",
  "audio/aac",
];
