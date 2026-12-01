import type { PushSkipReason } from "../services/notification.service.js";

/**
 * Kullanici detayindan tekil bildirim gonderiminin sonucu (`?notif_result=`) → backoffice mesaji.
 *
 * 2026-12-01: kullanicinin push_token'i yoktu; inbox satiri yazildi, FCM atlandi ama panel
 * yesil "Saved to DB" gosterdi ve kurucu bildirimin neden gelmedigini goremedi. Basari mesaji
 * yalniz FCM'e gercekten gittiyse; aksi halde sebep acikca yazilir.
 *
 * `PushSkipReason`'a yeni sebep eklenince bu harita derlenmez (Record) — mesaj yazmadan gecilmez.
 */
export type NotifFormCode = "missing_fields" | "stale_form" | "error";
export type NotifResultCode = "sent" | PushSkipReason | NotifFormCode;

export interface NotifFlash {
  ok: boolean;
  text: string;
}

const INBOX_ONLY = "Bildirim yalnız uygulama içi gelen kutusuna yazıldı.";

const MESSAGES: Record<NotifResultCode, NotifFlash> = {
  sent: { ok: true, text: "Gönderildi: bildirim FCM'e iletildi ve gelen kutusuna yazıldı." },
  no_token: {
    ok: false,
    text: `Gönderilmedi: kullanıcının cihaz token'ı yok — uygulamada bildirim izni verilmemiş (ya da yeniden kurulumdan sonra izin istenmemiş). ${INBOX_ONLY}`,
  },
  pref_disabled: { ok: false, text: `Gönderilmedi: kullanıcı bu bildirim kategorisini ayarlardan kapatmış. ${INBOX_ONLY}` },
  fcm_error: { ok: false, text: "Gönderilmedi: FCM hata döndü (geçersiz token ise silindi) — ayrıntı sunucu loglarında [NotificationService]." },
  fcm_unavailable: { ok: false, text: `Gönderilmedi: sunucuda FCM yapılandırılmamış. ${INBOX_ONLY}` },
  template_missing: { ok: false, text: `Gönderilmedi: bildirim şablonu bulunamadı. ${INBOX_ONLY}` },
  user_not_found: { ok: false, text: "Gönderilmedi: kullanıcı bulunamadı." },
  seed_profile: { ok: false, text: "Gönderilmedi: seed profillere bildirim gönderilmez (gelen kutusuna da yazılmadı)." },
  missing_fields: { ok: false, text: "Başlık ve metin zorunlu." },
  stale_form: { ok: false, text: "Form eskimiş — sayfayı yenileyip tekrar gönder." },
  error: { ok: false, text: "Gönderim sırasında hata oluştu — sunucu loglarına bak." },
};

/** Yalniz haritanin KENDI anahtari (`?notif_result=constructor` prototipe dusmesin). */
export function notifFlash(code: unknown): NotifFlash | null {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(MESSAGES, code)
    ? MESSAGES[code as NotifResultCode]
    : null;
}
