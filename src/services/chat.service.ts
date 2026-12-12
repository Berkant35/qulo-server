import { supabase } from "../config/supabase.js";
import { NotificationService } from "./notification.service.js";
import { blockService } from "./block.service.js";
import { Errors } from "../utils/errors.js";
import { assertUuid } from "../utils/validation.js";
import { env } from "../config/env.js";
import { normalizeUploadedImage, NORMAL_GORSEL_MIME } from "../utils/image-normalize.js";
import { DEGISMEZ_DOSYA_CACHE_CONTROL } from "../constants/storage.js";
import { CHAT_MEDIA_BUCKET } from "../constants/chat-media.js";

/**
 * `uploadMedia`'nin yazdigi dosya adi (`<zaman damgasi>.<uzanti>`): tek yol parcasi. Alt klasor, `..`,
 * `%` kodlamasi, sorgu dizesi ve parca (`#`) gecmez.
 */
const MEDYA_DOSYA_ADI = /^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;

/**
 * Mesajdaki medya URL'si bu eslesmenin klasorunu gostermek zorunda: `chat-media/<matchId>/<dosya>`.
 * Yalniz bucket oneki yetmiyordu — herkese acik bucket'ta baska sohbetin dosyasi gonderilebiliyordu.
 */
function eslesmeMedyasiMi(url: string, matchId: string): boolean {
  const onek = `${env.SUPABASE_URL}/storage/v1/object/public/${CHAT_MEDIA_BUCKET}/${matchId}/`;
  return url.startsWith(onek) && MEDYA_DOSYA_ADI.test(url.slice(onek.length));
}

interface Match {
  id: string;
  user1_id: string;
  user2_id: string;
  is_active: boolean;
  media_enabled_by_user1: boolean;
  media_enabled_by_user2: boolean;
}

interface MessageReaction {
  emoji: string;
  user_id: string;
}

interface Message {
  id: string;
  match_id: string;
  sender_id: string;
  content: string;
  is_image: boolean;
  audio_url?: string | null;
  audio_duration_seconds?: number | null;
  read_at?: string | null;
  deleted_at?: string | null;
  created_at: string;
  reactions: MessageReaction[];
}

interface GetMessagesResult {
  messages: Message[];
  total: number;
  page: number;
  limit: number;
}

export class ChatService {
  private async verifyMatchAccess(userId: string, matchId: string): Promise<Match> {
    assertUuid(userId, "userId");
    assertUuid(matchId, "matchId");

    const { data: match, error } = await supabase
      .from("matches")
      .select("id, user1_id, user2_id, is_active, media_enabled_by_user1, media_enabled_by_user2")
      .eq("id", matchId)
      .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
      .single();

    if (error || !match) {
      throw Errors.NOT_MATCHED();
    }

    if (!match.is_active) {
      throw Errors.MATCH_INACTIVE();
    }

    return match as Match;
  }

  async getMessages(userId: string, matchId: string, page = 1, limit = 30): Promise<GetMessagesResult> {
    const match = await this.verifyMatchAccess(userId, matchId);

    const offset = (page - 1) * limit;

    const { data: messages, error, count } = await supabase
      .from("messages")
      .select("*, reactions:message_reactions(emoji, user_id)", { count: "exact" })
      .eq("match_id", match.id)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      console.error("[chat] getMessages error:", error);
      throw Errors.SERVER_ERROR();
    }

    return {
      messages: messages ?? [],
      total: count ?? 0,
      page,
      limit,
    };
  }

  async uploadMedia(userId: string, matchId: string, fileBuffer: Buffer, mimeType: string, options?: { skipMediaCheck?: boolean }) {
    const match = await this.verifyMatchAccess(userId, matchId);

    if (!options?.skipMediaCheck && (!match.media_enabled_by_user1 || !match.media_enabled_by_user2)) {
      throw Errors.MEDIA_NOT_ENABLED();
    }

    // Gorseller JPEG'e normalize edilir (bkz. utils/image-normalize); ses oldugu gibi yazilir.
    const ses = mimeType.startsWith("audio/");
    const govde = ses ? fileBuffer : await normalizeUploadedImage(fileBuffer, "chat");
    const fileName = `${matchId}/${Date.now()}.${ses ? "m4a" : "jpg"}`;

    const { error: uploadError } = await supabase.storage
      .from(CHAT_MEDIA_BUCKET)
      .upload(fileName, govde, {
        contentType: ses ? mimeType : NORMAL_GORSEL_MIME,
        cacheControl: DEGISMEZ_DOSYA_CACHE_CONTROL,
        upsert: false,
      });

    if (uploadError) {
      console.error("[chat] media upload failed:", uploadError);
      throw Errors.SERVER_ERROR();
    }

    const { data: urlData } = supabase.storage
      .from(CHAT_MEDIA_BUCKET)
      .getPublicUrl(fileName);

    return { url: urlData.publicUrl };
  }

  async sendMessage(
    userId: string,
    matchId: string,
    content: string,
    isImage = false,
    audioUrl?: string,
    audioDuration?: number,
  ) {
    const match = await this.verifyMatchAccess(userId, matchId);

    // Block check — prevent blocked users from sending messages
    const recipientId = match.user1_id === userId ? match.user2_id : match.user1_id;
    if (await blockService.isBlocked(userId, recipientId)) {
      throw Errors.USER_BLOCKED();
    }

    // Media permission check — both users must have enabled media sharing
    if (isImage || audioUrl) {
      if (!match.media_enabled_by_user1 || !match.media_enabled_by_user2) {
        throw Errors.MEDIA_NOT_ENABLED();
      }
    }

    // Medya URL'si yalniz bu eslesmenin depo klasorunden (uploadMedia'nin yazdigi yol).
    if (audioUrl && !eslesmeMedyasiMi(audioUrl, match.id)) {
      throw Errors.VALIDATION_ERROR({ audio_url: "must reference this match's chat-media storage" });
    }
    if (isImage && !eslesmeMedyasiMi(content, match.id)) {
      throw Errors.VALIDATION_ERROR({ content: "image content must reference this match's chat-media storage" });
    }

    // Chat lock check — if there's an unanswered question with chat lock, block messages
    const { data: lockedQuestion } = await supabase
      .from("chat_questions")
      .select("id")
      .eq("match_id", matchId)
      .eq("has_chat_lock", true)
      .is("answered_option", null)
      .limit(1)
      .maybeSingle();

    if (lockedQuestion) {
      // Allow the question message marker itself (starts with __QUESTION__)
      if (!content.startsWith("__QUESTION__")) {
        throw Errors.CHAT_LOCKED();
      }
    }

    const insertData: Record<string, unknown> = {
      match_id: match.id,
      sender_id: userId,
      content,
      is_image: isImage,
    };

    if (audioUrl) {
      insertData.audio_url = audioUrl;
      insertData.audio_duration_seconds = audioDuration;
    }

    const { data: message, error } = await supabase
      .from("messages")
      .insert(insertData)
      .select("*")
      .single();

    if (error) {
      console.error("[chat] sendMessage error:", error);
      throw Errors.SERVER_ERROR();
    }

    // Determine other user and send push notification
    const otherUserId = match.user1_id === userId ? match.user2_id : match.user1_id;
    // Ses kendi sablonunu alir: fotografin ozel sablonu vardi ama sesli mesaj
    // "size mesaj gonderdi" diyordu — alici neyin geldigini bildirimden anlayamiyordu.
    const pushType = audioUrl ? "new_message_voice" : isImage ? "new_message_image" : "new_message";

    // Fire-and-forget push notification (resolve sender name for template)
    void NotificationService.getUserDisplayName(userId).then((senderName) =>
      NotificationService.sendPush(otherUserId, pushType, { name: senderName }, undefined, {
        actionUrl: `/chat/${match.id}`,
      }),
    ).catch((err) => {
      console.error(`[chat] Push notification failed for match=${matchId}:`, (err as Error)?.message ?? err);
    });

    return message;
  }

  async deleteMessage(userId: string, matchId: string, messageId: string) {
    const match = await this.verifyMatchAccess(userId, matchId);
    assertUuid(messageId, "messageId");

    // Fetch the message to verify ownership
    const { data: message, error: fetchError } = await supabase
      .from("messages")
      .select("id, sender_id")
      .eq("id", messageId)
      .eq("match_id", match.id)
      .is("deleted_at", null)
      .single();

    if (fetchError || !message) {
      throw Errors.MESSAGE_NOT_FOUND();
    }

    if (message.sender_id !== userId) {
      throw Errors.MESSAGE_NOT_OWNER();
    }

    const { error } = await supabase
      .from("messages")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", messageId);

    if (error) {
      console.error("[chat] deleteMessage error:", error);
      throw Errors.SERVER_ERROR();
    }

    return { success: true };
  }

  async addReaction(userId: string, matchId: string, messageId: string, emoji: string) {
    await this.verifyMatchAccess(userId, matchId);
    assertUuid(messageId, "messageId");

    const { error: insertError } = await supabase
      .from("message_reactions")
      .insert({ message_id: messageId, user_id: userId, emoji });

    if (insertError) {
      // Unique constraint violation → toggle off (remove reaction)
      if (insertError.code === "23505") {
        const { error: deleteError } = await supabase
          .from("message_reactions")
          .delete()
          .eq("message_id", messageId)
          .eq("user_id", userId)
          .eq("emoji", emoji);

        if (deleteError) {
          console.error("[chat] removeReaction error:", deleteError);
          throw Errors.SERVER_ERROR();
        }

        return { toggled: "removed" as const };
      }

      console.error("[chat] addReaction error:", insertError);
      throw Errors.SERVER_ERROR();
    }

    return { toggled: "added" as const };
  }

  async markAsRead(userId: string, matchId: string) {
    const match = await this.verifyMatchAccess(userId, matchId);

    const { error } = await supabase
      .from("messages")
      .update({ read_at: new Date().toISOString() })
      .eq("match_id", match.id)
      .neq("sender_id", userId)
      .is("read_at", null);

    if (error) {
      console.error("[chat] markAsRead error:", error);
      throw Errors.SERVER_ERROR();
    }

    return { success: true };
  }
}

export const chatService = new ChatService();
