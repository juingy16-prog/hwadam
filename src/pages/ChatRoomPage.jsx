import { useEffect, useRef, useState, useCallback } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useNotification } from '../contexts/NotificationContext';
import {
  fetchMessages, fetchMessagesAfter, fetchMessageById, sendMessage, uploadChatImage, supabase,
  adminResetMessages, broadcastMessagesReset, SYSTEM_CHANNEL, RESET_EVENT,
} from '../utils/supabaseClient';
import MessageBubble from '../components/MessageBubble';
import ImageUploader from '../components/ImageUploader';
import ImageViewer from '../components/ImageViewer';
import Toast from '../components/Toast';
import { ArrowLeft, Send, EyeOff, Eye, Bell, BellOff, Users, ChevronDown, X, Trash2 } from 'lucide-react';
import { EMOJI_COLORS } from '../constants/emoji';
const DEFAULT_MY_COLOR = '#1e3a5f';
const EMOJI_KEY = 'hwadam-profile-emoji';
const PAGE_SIZE = 60;
const POLL_MS   = 20000;   // 실시간 연결이 조용히 죽었을 때를 대비한 보조 확인 주기

// 메시지 id 를 클라이언트에서 미리 생성 → 재시도해도 서버에 한 번만 저장됨
function newId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// 아직 서버에서 확정되지 않은 메시지 (전송 중 / 실패 / 정보 일부만 받은 것)
const isProvisional = (m) => m.pending || m.failed || m.partial;
const sortKey = (m) => (m.pending || m.failed ? Infinity : Date.parse(m.created_at));

/**
 * 메시지 목록 합치기 — id 기준 중복 제거 + 시간순 정렬.
 * 바뀐 게 없으면 기존 배열을 그대로 돌려줘서 불필요한 다시 그리기를 막음.
 */
function mergeMessages(prev, incoming) {
  if (!incoming?.length) return prev;
  const map = new Map(prev.map((m) => [m.id, m]));
  let changed = false;
  for (const m of incoming) {
    const ex = map.get(m.id);
    if (!ex || (isProvisional(ex) && !isProvisional(m))) { map.set(m.id, m); changed = true; }
  }
  if (!changed) return prev;
  return [...map.values()].sort((a, b) => sortKey(a) - sortKey(b));
}

export default function ChatRoomPage() {
  const { roomId }  = useParams();
  const { state }   = useLocation();
  const navigate    = useNavigate();
  const { user, profile, isAdmin } = useAuth();
  const { notifEnabled, toggleNotifications } = useNotification();

  const [messages, setMessages]         = useState([]);
  const [text, setText]                 = useState('');
  const [privacyMode, setPrivacyMode]   = useState(false);
  const [imagePreview, setImagePreview] = useState(null);
  const [onlineCount, setOnlineCount]   = useState(1);
  const [toasts, setToasts]             = useState([]);
  const [hasMore, setHasMore]           = useState(false);
  const [loadingMore, setLoadingMore]   = useState(false);
  const [unreadNew, setUnreadNew]       = useState(0);
  const [replyTo, setReplyTo]           = useState(null);
  const [resetting, setResetting]       = useState(false);
  const [viewerSrc, setViewerSrc]       = useState(null);
  const [channelKey, setChannelKey]     = useState(0);   // 바꾸면 실시간 채널 재연결

  const profileEmoji  = state?.profileEmoji ?? localStorage.getItem(EMOJI_KEY) ?? null;
  const myBubbleColor = EMOJI_COLORS[profileEmoji] ?? DEFAULT_MY_COLOR;
  const myId = profile?.id ?? user?.id ?? null;

  const bottomRef       = useRef(null);
  const mainRef         = useRef(null);
  const inputRef        = useRef(null);
  const channelRef      = useRef(null);
  const systemChRef     = useRef(null);
  const justLoadedMore  = useRef(false);
  const isInitialLoad   = useRef(true);
  const presenceTimer   = useRef(null);
  const isNearBottom    = useRef(true);
  const messagesRef     = useRef([]);
  const myIdRef         = useRef(myId);
  const draftsRef       = useRef(new Map());   // 재전송용 원본 (id → draft)
  const syncingRef      = useRef(false);
  const initialLoadedRef = useRef(false);
  const profileRef      = useRef(profile);

  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => { myIdRef.current = myId; }, [myId]);
  useEffect(() => { profileRef.current = profile; }, [profile]);

  // ─── 토스트 ────────────────────────────────────────────────
  const addToast = useCallback((msg, type = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, msg, type }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3500);
  }, []);

  // ─── 최초 메시지 로드 ───────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    isInitialLoad.current = true;
    initialLoadedRef.current = false;
    setMessages([]);
    fetchMessages(roomId, PAGE_SIZE)
      .then((msgs) => {
        if (cancelled) return;
        setMessages((prev) => mergeMessages(prev, msgs));
        setHasMore(msgs.length >= PAGE_SIZE);
      })
      .catch(() => { if (!cancelled) addToast('메시지를 불러오지 못했습니다.', 'error'); })
      .finally(() => { if (!cancelled) initialLoadedRef.current = true; });
    return () => { cancelled = true; };
  }, [roomId, addToast]);

  // ─── 놓친 메시지 채우기 (재연결·화면 복귀·주기 확인 시) ────
  const syncNewer = useCallback(async () => {
    // 첫 로드가 끝나기 전엔 생략 (입장 시 같은 조회를 두 번 하지 않도록)
    if (syncingRef.current || !initialLoadedRef.current) return;
    syncingRef.current = true;
    try {
      const confirmed = messagesRef.current.filter((m) => !m.pending && !m.failed);
      const last = confirmed[confirmed.length - 1];
      const newer = last
        ? await fetchMessagesAfter(roomId, last.created_at)
        : await fetchMessages(roomId, PAGE_SIZE);
      if (newer.length) setMessages((prev) => mergeMessages(prev, newer));
    } catch { /* 네트워크 오류 — 다음 기회에 다시 시도 */ }
    finally { syncingRef.current = false; }
  }, [roomId]);

  // ─── 이전 메시지 더 보기 ────────────────────────────────────
  async function loadMore() {
    const oldest = messages.find((m) => !isProvisional(m));
    if (!hasMore || loadingMore || !oldest) return;
    setLoadingMore(true);
    try {
      const older = await fetchMessages(roomId, PAGE_SIZE, oldest.created_at);
      if (older.length) {
        justLoadedMore.current = true;
        setMessages((prev) => mergeMessages(prev, older));
      }
      setHasMore(older.length >= PAGE_SIZE);
    } catch { /* ignore */ }
    setLoadingMore(false);
  }

  // ─── Realtime 구독 + Presence ───────────────────────────────
  // 내 계정 정보는 ref 로 읽어서, 로그인 정보가 늦게 와도 채널이 끊겼다 붙지 않게 함
  useEffect(() => {
    const channel = supabase
      .channel(`room:${roomId}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'messages', filter: `room_id=eq.${roomId}` },
        async ({ new: raw }) => {
          // 내가 지금 보내는 중인 메시지 → 전송 응답에서 확정되므로 건너뜀
          if (draftsRef.current.has(raw.id)) return;
          // 이미 확정된 메시지는 건너뜀
          const list = messagesRef.current;
          if (list.some((m) => m.id === raw.id && !isProvisional(m))) return;

          // 보낸 사람·답장 원본을 화면에 있는 정보로 먼저 채움 → 서버 추가 조회 없이 즉시 표시
          const prof = raw.sender_id === myIdRef.current && profileRef.current
            ? profileRef.current
            : list.find((m) => m.profiles?.id === raw.sender_id)?.profiles;
          const replySrc = raw.reply_to_id ? list.find((m) => m.id === raw.reply_to_id) : null;

          let msg = null;
          if (prof && (!raw.reply_to_id || replySrc)) {
            msg = {
              ...raw,
              profiles: prof,
              reply_to: replySrc
                ? { id: replySrc.id, content: replySrc.content, image_url: replySrc.image_url, profiles: replySrc.profiles }
                : null,
            };
          } else {
            // 처음 보는 사람이거나 오래된 메시지에 답장한 경우에만 서버 조회
            try { msg = await fetchMessageById(raw.id); } catch { /* fallback below */ }
            if (!msg) msg = { ...raw, profiles: prof ?? null, reply_to: null, partial: true };
          }

          setMessages((prev) => mergeMessages(prev, [msg]));

          if (raw.sender_id !== myIdRef.current) {
            const preview = raw.is_private ? '🔒 스텔스 메시지' : (raw.content || '📷 이미지');
            addToast(`${msg.profiles?.nickname ?? '상대방'}: ${preview}`, 'message');
          }
        }
      )
      // Presence — 디바운스로 잦은 재렌더 방지
      .on('presence', { event: 'sync' }, () => {
        const st = channel.presenceState();
        clearTimeout(presenceTimer.current);
        presenceTimer.current = setTimeout(() => setOnlineCount(Object.keys(st).length), 400);
      })
      .subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          syncNewer();   // 연결(재연결) 직후, 끊겨 있던 동안 온 메시지 채우기
          await channel.track({ userId: myIdRef.current ?? 'anon', joinedAt: Date.now() });
        }
        // 오류 시 재연결은 Supabase 가 자체적으로 처리 (중복 재연결로 서버 부담 주지 않음)
      });

    channelRef.current = channel;
    return () => {
      clearTimeout(presenceTimer.current);
      supabase.removeChannel(channel);
    };
  }, [roomId, channelKey, syncNewer, addToast]);

  // ─── 화면 복귀 / 인터넷 재연결 / 주기 확인 ─────────────────
  useEffect(() => {
    const onResume = () => {
      if (document.visibilityState !== 'visible') return;
      const st = channelRef.current?.state;
      if (st !== 'joined' && st !== 'joining') setChannelKey((k) => k + 1);   // 끊겼으면 다시 연결
      else syncNewer();
    };
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('online', onResume);
    window.addEventListener('focus', onResume);
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible') syncNewer();
    }, POLL_MS);
    return () => {
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('online', onResume);
      window.removeEventListener('focus', onResume);
      clearInterval(poll);
    };
  }, [syncNewer]);

  // ─── 운영자 메시지 초기화 ──────────────────────────────────
  const clearLocalMessages = useCallback(() => {
    setMessages([]);
    setHasMore(false);
    setReplyTo(null);
    setUnreadNew(0);
    draftsRef.current.clear();
  }, []);

  // 다른 운영자가 초기화하면 내 화면도 비움 (전체 초기화 or 이 방 초기화)
  useEffect(() => {
    const ch = supabase
      .channel(SYSTEM_CHANNEL)
      .on('broadcast', { event: RESET_EVENT }, ({ payload }) => {
        if (payload?.roomId && payload.roomId !== roomId) return;
        clearLocalMessages();
        addToast('운영자가 메시지를 초기화했습니다.', 'info');
      })
      .subscribe();
    systemChRef.current = ch;
    return () => {
      systemChRef.current = null;
      supabase.removeChannel(ch);
    };
  }, [roomId, addToast, clearLocalMessages]);

  async function handleAdminReset() {
    if (!isAdmin || resetting) return;
    if (!window.confirm('이 방의 모든 메시지를 삭제할까요?\n(계정은 유지되며, 되돌릴 수 없습니다)')) return;
    setResetting(true);
    try {
      const count = await adminResetMessages(roomId);
      clearLocalMessages();
      broadcastMessagesReset(roomId, systemChRef.current).catch(() => {});
      addToast(`메시지 ${count}개를 삭제했습니다.`, 'info');
    } catch (err) {
      addToast(`초기화 실패: ${err.message}`, 'error');
    } finally {
      setResetting(false);
    }
  }

  // ─── 스크롤 위치 감지 ──────────────────────────────────────
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const onScroll = () => {
      const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 80;
      isNearBottom.current = nearBottom;
      if (nearBottom) setUnreadNew(0);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  // ─── 스크롤 제어 ────────────────────────────────────────────
  const lastMsg = messages[messages.length - 1];
  const lastId  = lastMsg?.id;
  useEffect(() => {
    if (!lastId) return;
    if (justLoadedMore.current) { justLoadedMore.current = false; return; }

    if (isInitialLoad.current) {
      bottomRef.current?.scrollIntoView({ behavior: 'instant' });
      isInitialLoad.current = false;
      return;
    }

    const last = messagesRef.current[messagesRef.current.length - 1];
    const isOwn = (last?.profiles?.id ?? last?.sender_id) === myIdRef.current;

    if (isNearBottom.current || isOwn) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
      setUnreadNew(0);
    } else {
      setUnreadNew((n) => n + 1);   // 위로 스크롤 중 — NEW 카운트만 올림
    }
  }, [lastId]);

  function scrollToLatest() {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    setUnreadNew(0);
  }

  const jumpToMessage = useCallback((id) => {
    const el = document.getElementById(`msg-${id}`);
    if (!el) { addToast('해당 메시지가 로드되어 있지 않습니다.', 'info'); return; }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('ring-2', 'ring-brand-500/60', 'rounded-2xl');
    setTimeout(() => el.classList.remove('ring-2', 'ring-brand-500/60', 'rounded-2xl'), 1200);
  }, [addToast]);

  const handleReply = useCallback((m) => {
    setReplyTo(m);
    setTimeout(() => inputRef.current?.focus(), 50);
  }, []);

  // ─── 클립보드 붙여넣기 ─────────────────────────────────────
  useEffect(() => {
    const handler = (e) => {
      const imgItem = Array.from(e.clipboardData?.items || []).find((i) => i.type.startsWith('image/'));
      if (imgItem) setImagePreview({ file: imgItem.getAsFile(), url: URL.createObjectURL(imgItem.getAsFile()) });
    };
    window.addEventListener('paste', handler);
    return () => window.removeEventListener('paste', handler);
  }, []);

  // ─── 드래그 앤 드롭 ────────────────────────────────────────
  function handleDrop(e) {
    e.preventDefault();
    const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith('image/'));
    if (file) setImagePreview({ file, url: URL.createObjectURL(file) });
  }

  // ─── 전송 ──────────────────────────────────────────────────
  // 실제 서버 전송 (최초 전송·재전송 공용). 같은 id 라 몇 번을 시도해도 한 번만 저장됨.
  const deliver = useCallback(async (draft) => {
    setMessages((prev) => prev.map((m) => (m.id === draft.id ? { ...m, pending: true, failed: false } : m)));
    try {
      if (draft.file && !draft.imageUrl) {
        draft.imageUrl = await uploadChatImage(draft.file, draft.senderId);
      }
      const sent = await sendMessage({
        id:         draft.id,
        roomId:     draft.roomId,
        senderId:   draft.senderId,
        content:    draft.content,
        imageUrl:   draft.imageUrl,
        isPrivate:  draft.isPrivate,
        emojiColor: draft.emojiColor,
        replyToId:  draft.replyToId,
      });
      if (sent) setMessages((prev) => mergeMessages(prev, [sent]));
      draftsRef.current.delete(draft.id);
      if (draft.localUrl) setTimeout(() => URL.revokeObjectURL(draft.localUrl), 10000);
    } catch {
      // 응답이 늦었을 뿐 실제론 저장됐다면, 실시간/주기 확인에서 자동으로 '실패'가 정상 메시지로 바뀜
      setMessages((prev) => prev.map((m) => (m.id === draft.id && m.pending ? { ...m, pending: false, failed: true } : m)));
    }
  }, []);

  async function handleSend(e) {
    e?.preventDefault();
    const body  = text.trim();
    const image = imagePreview;
    if (!body && !image) return;

    const senderId = myId;
    if (!senderId) { addToast('사용자 정보를 불러오지 못했습니다. 새로고침해주세요.', 'error'); return; }

    // 입력창을 '먼저' 비움 → 응답이 늦어도 엔터를 여러 번 쳐서 중복 전송되는 일이 없음
    setText('');
    setImagePreview(null);
    setReplyTo(null);
    inputRef.current?.focus();

    const draft = {
      id:         newId(),
      roomId,
      senderId,
      content:    body || null,
      file:       image?.file ?? null,
      localUrl:   image?.url ?? null,
      imageUrl:   null,
      isPrivate:  privacyMode,
      emojiColor: myBubbleColor,
      replyToId:  replyTo?.id ?? null,
    };
    draftsRef.current.set(draft.id, draft);

    // 화면에 바로 표시 (전송 중…)
    setMessages((prev) => mergeMessages(prev, [{
      id:          draft.id,
      sender_id:   senderId,
      content:     draft.content,
      image_url:   draft.localUrl,
      is_private:  draft.isPrivate,
      emoji_color: draft.emojiColor,
      created_at:  new Date().toISOString(),
      reply_to_id: draft.replyToId,
      profiles:    profile ?? { id: senderId, nickname: '', avatar_url: profileEmoji },
      reply_to:    replyTo ? { id: replyTo.id, content: replyTo.content, image_url: replyTo.image_url, profiles: replyTo.profiles } : null,
      pending:     true,
    }]));

    deliver(draft);
  }

  const handleRetry = useCallback((id) => {
    const draft = draftsRef.current.get(id);
    if (draft) deliver(draft);
  }, [deliver]);

  const handleDiscard = useCallback((id) => {
    const draft = draftsRef.current.get(id);
    if (draft?.localUrl) URL.revokeObjectURL(draft.localUrl);
    draftsRef.current.delete(id);
    setMessages((prev) => prev.filter((m) => m.id !== id));
  }, []);

  function handleKeyDown(e) {
    // 한글 조합 중 엔터는 무시 (마지막 글자가 한 번 더 전송되는 문제 방지)
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); }
  }

  return (
    <>
    <div
      className="relative flex flex-col h-screen bg-zinc-950 text-white select-none"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
    >
      {/* 헤더 */}
      <header className="flex items-center gap-3 px-4 py-3 border-b border-zinc-800/60 bg-zinc-900/70 backdrop-blur-sm shrink-0">
        <button onClick={() => navigate('/')}
          className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold truncate">{state?.code ?? '채팅방'}</p>
          <p className="text-xs text-zinc-500 flex items-center gap-1">
            <Users className="w-3 h-3" />
            {onlineCount}명 접속 중
          </p>
        </div>
        {isAdmin && (
          <button onClick={handleAdminReset} disabled={resetting}
            title="이 방 메시지 초기화 (운영자)"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-red-400 hover:bg-zinc-800 disabled:opacity-40 transition-colors">
            <Trash2 className="w-4 h-4" />
          </button>
        )}
        <button onClick={toggleNotifications}
          className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors">
          {notifEnabled ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
        </button>
      </header>

      {/* 메시지 리스트 */}
      <main ref={mainRef} className="flex-1 overflow-y-auto px-4 py-4 space-y-2 scroll-smooth relative">
        {/* 이전 메시지 더 보기 */}
        {hasMore && (
          <div className="flex justify-center py-1">
            <button
              onClick={loadMore}
              disabled={loadingMore}
              className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors px-4 py-1.5 rounded-full border border-zinc-700 hover:border-zinc-500 disabled:opacity-40"
            >
              {loadingMore ? '불러오는 중...' : '이전 메시지 보기'}
            </button>
          </div>
        )}

        {messages.map((msg) => (
          <MessageBubble
            key={msg.id}
            message={msg}
            isMe={(msg.profiles?.id ?? msg.sender_id) === myId}
            onReply={handleReply}
            onJumpTo={jumpToMessage}
            onImageClick={setViewerSrc}
            onRetry={handleRetry}
            onDiscard={handleDiscard}
          />
        ))}
        <div ref={bottomRef} />
      </main>

      {/* NEW 뱃지 — 위로 스크롤 중 새 메시지 수신 시 */}
      {unreadNew > 0 && (
        <button
          onClick={scrollToLatest}
          className="absolute bottom-24 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1.5 px-4 py-2 bg-brand-600 hover:bg-brand-500 text-white text-xs font-bold rounded-full shadow-xl transition-all animate-bounce"
        >
          NEW {unreadNew}
          <ChevronDown className="w-3.5 h-3.5" />
        </button>
      )}

      {/* 답장 미리보기 */}
      {replyTo && (
        <div className="px-4 pb-1 shrink-0 animate-slide-up">
          <div className="flex items-center gap-2 bg-zinc-800/80 border border-zinc-700 rounded-xl px-3 py-2">
            <div className="flex-1 border-l-2 border-brand-500 pl-2 min-w-0">
              <p className="text-[10px] font-semibold text-brand-400 truncate">{replyTo.profiles?.nickname}</p>
              <p className="text-xs text-zinc-400 truncate">
                {replyTo.content || (replyTo.image_url ? '📷 이미지' : '...')}
              </p>
            </div>
            <button onClick={() => setReplyTo(null)} className="shrink-0 text-zinc-500 hover:text-white p-1 transition-colors">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* 이미지 미리보기 */}
      {imagePreview && (
        <div className="px-4 pb-2 shrink-0 animate-slide-up">
          <div className="relative inline-block">
            <img src={imagePreview.url} alt="preview"
              className="max-h-32 rounded-xl border border-zinc-700 object-cover" />
            <button
              onClick={() => { URL.revokeObjectURL(imagePreview.url); setImagePreview(null); }}
              className="absolute -top-2 -right-2 bg-zinc-700 hover:bg-zinc-600 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs">
              ×
            </button>
          </div>
        </div>
      )}

      {/* 입력창 */}
      <form
        onSubmit={handleSend}
        className="flex items-end gap-2 px-4 py-3 border-t border-zinc-800/60 bg-zinc-900/70 backdrop-blur-sm shrink-0"
      >
        <ImageUploader onFile={(file) => setImagePreview({ file, url: URL.createObjectURL(file) })} />

        <button
          type="button"
          onClick={() => setPrivacyMode((p) => !p)}
          title={privacyMode ? '스텔스 ON' : '스텔스 OFF'}
          className={`shrink-0 w-9 h-9 flex items-center justify-center rounded-xl transition-colors ${
            privacyMode
              ? 'bg-brand-600/30 text-brand-400 ring-1 ring-brand-600/50'
              : 'bg-zinc-800 text-zinc-400 hover:text-white hover:bg-zinc-700'
          }`}
        >
          {privacyMode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>

        <textarea
          ref={inputRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={privacyMode ? '🔒 스텔스 모드' : '메시지 입력...'}
          rows={1}
          className="flex-1 bg-zinc-800 border border-zinc-700 focus:border-brand-500 rounded-xl px-4 py-2.5 text-sm text-white placeholder-zinc-500 outline-none resize-none max-h-32 transition-colors leading-relaxed"
          style={{ fieldSizing: 'content' }}
        />

        <button
          type="submit"
          disabled={!text.trim() && !imagePreview}
          className="shrink-0 w-9 h-9 flex items-center justify-center rounded-xl bg-brand-600 hover:bg-brand-500 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          <Send className="w-4 h-4" />
        </button>
      </form>
    </div>

    {viewerSrc && <ImageViewer src={viewerSrc} onClose={() => setViewerSrc(null)} />}
    <Toast toasts={toasts} />
    </>
  );
}
