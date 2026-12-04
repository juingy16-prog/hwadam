import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error('[HWADAM] .env 파일에 VITE_SUPABASE_URL과 VITE_SUPABASE_ANON_KEY를 설정해주세요.');
}

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,       // 세션 자동 유지 (localStorage)
    autoRefreshToken: true,
    detectSessionInUrl: false,
  },
  realtime: {
    params: { eventsPerSecond: 10 },
  },
});

// ─── Auth Helpers ──────────────────────────────────────────────

/**
 * 닉네임 + 비밀번호로 회원가입
 * Supabase Auth는 이메일 기반이므로 nickname@hwadam-user.com 형태로 내부 처리
 */
export async function signUp(nickname, password) {
  const fakeEmail = `${nickname.toLowerCase()}@hwadam-user.com`;
  const { data, error } = await supabase.auth.signUp({
    email: fakeEmail,
    password,
    options: { data: { nickname } },
  });
  if (error) throw error;
  return data;
}

/**
 * 닉네임 + 비밀번호로 로그인
 */
export async function signIn(nickname, password) {
  const fakeEmail = `${nickname.toLowerCase()}@hwadam-user.com`;
  const { data, error } = await supabase.auth.signInWithPassword({
    email: fakeEmail,
    password,
  });
  if (error) throw error;
  return data;
}

export async function signOut() {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

export async function getSession() {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  return data.session;
}

// ─── Room Helpers ──────────────────────────────────────────────

/**
 * 비밀 코드로 방을 조회하거나 없으면 생성
 */
export async function getOrCreateRoom(code, userId) {
  // 조회
  const { data: existing, error: selectErr } = await supabase
    .from('rooms')
    .select('*')
    .eq('code', code)
    .single();

  if (selectErr && selectErr.code !== 'PGRST116') throw selectErr; // 404 제외 나머지 에러
  if (existing) return existing;

  // 프로필 존재 여부 확인 후 created_by 결정
  const { data: profileRow } = await supabase
    .from('profiles')
    .select('id')
    .eq('id', userId)
    .single();

  const { data: created, error: insertErr } = await supabase
    .from('rooms')
    .insert({ code, created_by: profileRow ? userId : null })
    .select()
    .single();

  if (insertErr) throw insertErr;
  return created;
}

// ─── Message Helpers ───────────────────────────────────────────

const MESSAGE_SELECT = `
  id, sender_id, content, image_url, is_private, emoji_color, created_at, reply_to_id,
  profiles:sender_id ( id, nickname, avatar_url ),
  reply_to:reply_to_id ( id, content, image_url, profiles:sender_id ( id, nickname, avatar_url ) )
`;

// 서버가 잠깐 느려도(무료 플랜 깨어나는 중 등) 실패로 처리하지 않도록 넉넉하게
const SEND_TIMEOUT_MS = 45000;

/**
 * 특정 방의 최근 메시지 목록 조회 (최대 60개)
 */
export async function fetchMessages(roomId, limit = 60, before = null) {
  let query = supabase
    .from('messages')
    .select(MESSAGE_SELECT)
    .eq('room_id', roomId)
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (before) query = query.lt('created_at', before);

  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).reverse();
}

/**
 * 특정 시각 이후 메시지 조회 — 연결이 끊겼다 돌아왔을 때 놓친 메시지 채우기용
 */
export async function fetchMessagesAfter(roomId, after, limit = 100) {
  const { data, error } = await supabase
    .from('messages')
    .select(MESSAGE_SELECT)
    .eq('room_id', roomId)
    .is('deleted_at', null)
    .gte('created_at', after)
    .order('created_at', { ascending: true })
    .limit(limit);
  if (error) throw error;
  return data ?? [];
}

/** 메시지 1개 조회 (실시간 수신 시 프로필·답장 정보까지 한 번에) */
export async function fetchMessageById(id) {
  const { data, error } = await supabase
    .from('messages')
    .select(MESSAGE_SELECT)
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * 메시지 전송
 * id 를 클라이언트에서 미리 만들어 보내므로, 재시도해도 같은 메시지가 두 번 저장되지 않음.
 */
export async function sendMessage({ id, roomId, senderId, content, imageUrl, isPrivate, emojiColor, replyToId }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const { data, error } = await supabase
      .from('messages')
      .insert({
        id,
        room_id:     roomId,
        sender_id:   senderId,
        content:     content || null,
        image_url:   imageUrl || null,
        is_private:  isPrivate ?? false,
        emoji_color: emojiColor || null,
        reply_to_id: replyToId || null,
      })
      .select(MESSAGE_SELECT)
      .abortSignal(controller.signal)
      .single();

    // 23505 = 이미 같은 id 로 저장됨 (이전 시도가 실제로는 성공) → 성공으로 처리
    if (error?.code === '23505' && id) return await fetchMessageById(id);
    if (error) throw error;
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Admin Helpers ─────────────────────────────────────────────

/** 모든 채팅방 클라이언트가 구독하는 시스템 브로드캐스트 채널 */
export const SYSTEM_CHANNEL = 'hwadam:system';
export const RESET_EVENT    = 'messages_reset';

/** 현재 로그인 유저가 운영자인지 (admin.sql 미적용 시 false) */
export async function checkIsAdmin() {
  const { data, error } = await supabase.rpc('is_admin');
  if (error) return false;
  return data === true;
}

/**
 * 운영자 전용 — 메시지 초기화 (계정은 유지)
 * @param {string|null} roomId  null 이면 전체 방
 * @returns {Promise<number>} 삭제된 메시지 수
 */
export async function adminResetMessages(roomId = null) {
  const { data, error } = await supabase.rpc('admin_reset_messages', { target_room: roomId });
  if (error) throw error;
  return data ?? 0;
}

/**
 * 접속 중인 다른 사용자들 화면에서도 메시지를 비우도록 알림.
 * 이미 구독 중인 시스템 채널이 있으면 그걸 쓰고, 없으면 잠깐 열었다 닫음.
 */
export async function broadcastMessagesReset(roomId = null, existingChannel = null) {
  const payload = { type: 'broadcast', event: RESET_EVENT, payload: { roomId } };
  if (existingChannel) { await existingChannel.send(payload); return; }

  const ch = supabase.channel(SYSTEM_CHANNEL);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 5000);
      ch.subscribe((status) => {
        if (status === 'SUBSCRIBED') { clearTimeout(timer); resolve(); }
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') { clearTimeout(timer); reject(new Error(status)); }
      });
    });
    await ch.send(payload);
  } finally {
    supabase.removeChannel(ch);
  }
}

// ─── Storage Helpers ───────────────────────────────────────────

const BUCKET = 'chat-images';

/**
 * 이미지 파일을 chat-images 버킷에 업로드하고 공용 URL 반환
 * @param {File} file
 * @param {string} userId
 * @returns {Promise<string>} publicUrl
 */
export async function uploadChatImage(file, userId) {
  const ext = file.name.split('.').pop() || 'png';
  const path = `${userId}/${Date.now()}.${ext}`;

  const { error: uploadErr } = await supabase.storage
    .from(BUCKET)
    .upload(path, file, { cacheControl: '3600', upsert: false });

  if (uploadErr) throw uploadErr;

  const { data } = supabase.storage.from(BUCKET).getPublicUrl(path);
  return data.publicUrl;
}

// ─── FCM Token Helpers ─────────────────────────────────────────

export async function upsertFcmToken(userId, token) {
  const { error } = await supabase
    .from('fcm_tokens')
    .upsert({ user_id: userId, token }, { onConflict: 'token' });
  if (error) throw error;
}

export async function deleteFcmToken(token) {
  const { error } = await supabase
    .from('fcm_tokens')
    .delete()
    .eq('token', token);
  if (error) throw error;
}
