import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { SvgIcon } from '../icons';
import DateTimePicker from './DateTimePicker';
import MemoVideoPlayer from './MemoVideoPlayer';
import MemoAudioPlayer from './MemoAudioPlayer';
import { compressImage, compressImageAttachment } from '../utils/image';
import {
  downloadUrlForKey,
  isSupported,
  pruneOrphans,
  putBlob,
  urlForKey,
} from '../utils/attachmentStore';
import { MEMO_UPDATED_EVENT, getMemosRaw, pushMemos } from '../api/client';
import { belongsToStudent } from '../utils/memoOwnership';

type AttachmentKind = 'image' | 'video' | 'audio' | 'doc' | 'file';

interface MemoAttachment {
  id: string;
  kind: AttachmentKind;
  name: string;
  mime: string;
  size: number;
  /** 服务端附件库中二进制本体的 key(新数据) */
  blobKey?: string;
  /** 旧数据的 base64 dataURL,仅用于兼容读取与一次性迁移 */
  dataUrl?: string;
}

interface MemoItem {
  id: string;
  text: string;
  done: boolean;
  createdAt: number;
  remindAt?: string;
  images?: string[];
  attachments?: MemoAttachment[];
  /** 归属的学生 ID;缺失表示旧数据,展示时对所有学生可见,认领后写入 */
  studentId?: string;
}

const MAX_TEXT_LEN = 80;
const MAX_IMAGES = 9;
const MAX_ATTACHMENTS = 5;

const MB = 1024 * 1024;

/**
 * 各类附件的单文件大小上限,0 表示不限制。
 * 二进制存 IndexedDB(非 localStorage),所以这些额度是真实可用的。
 */
const SIZE_LIMITS: Record<AttachmentKind, number> = {
  image: 20 * MB,
  video: 100 * MB,
  audio: 0, // 不限制
  doc: 50 * MB,
  file: 200 * MB,
};

const KIND_LABELS: Record<AttachmentKind, string> = {
  image: '图片',
  video: '视频',
  audio: '音频',
  doc: '文档',
  file: '文件',
};

const KIND_ICONS: Record<AttachmentKind, string> = {
  image: 'picture',
  video: 'videoframe',
  audio: 'audiowave',
  doc: 'docfile',
  file: 'paperclip',
};

const VIDEO_ACCEPT = 'video/*';
const AUDIO_ACCEPT = 'audio/*';

/** 单条录音时长上限:防忘关录音;opus 码率约 1MB/分钟,远碰不到服务端 512MB 上限 */
const MAX_RECORD_SECONDS = 10 * 60;

/**
 * 录音是否可用。浏览器只允许在安全上下文(https / localhost)里访问麦克风,
 * 局域网 http 直连时恒为 false —— 此时干脆不渲染录音按钮,避免点了没反应。
 */
const recorderSupported = (): boolean =>
  typeof window !== 'undefined' &&
  window.isSecureContext === true &&
  typeof navigator !== 'undefined' &&
  !!navigator.mediaDevices &&
  typeof window.MediaRecorder !== 'undefined';

/** 首选录音格式:Chrome / 安卓出 webm(opus),iPhone Safari 出 mp4(aac),现有音频播放器都能放 */
const RECORDER_MIME_CANDIDATES: Array<[string, string]> = [
  ['audio/webm;codecs=opus', 'webm'],
  ['audio/webm', 'webm'],
  ['audio/mp4;codecs=mp4a.40.2', 'm4a'],
  ['audio/mp4', 'm4a'],
];

const pickRecorderMime = (): { mime: string; ext: string } | undefined => {
  if (typeof window.MediaRecorder?.isTypeSupported !== 'function') {
    return undefined;
  }
  const hit = RECORDER_MIME_CANDIDATES.find(([m]) =>
    window.MediaRecorder.isTypeSupported(m),
  );
  return hit ? { mime: hit[0], ext: hit[1] } : undefined;
};

const extFromMime = (mime: string): string =>
  mime.includes('mp4') ? 'm4a' : mime.includes('webm') ? 'webm' : 'audio';

const fmtRecTime = (s: number): string => {
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
};

/** 常见文档扩展名:部分系统给出的 mime 为空,需要用扩展名兜底判断 */
const DOC_EXTENSIONS = new Set([
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'txt',
  'csv',
  'rtf',
  'md',
  'odt',
  'ods',
  'odp',
  'pages',
  'numbers',
  'key',
]);

const isDocument = (mime: string, name: string): boolean => {
  if (
    mime === 'application/pdf' ||
    mime === 'application/msword' ||
    mime === 'application/rtf' ||
    mime.startsWith('text/') ||
    mime.startsWith('application/vnd.ms-') ||
    mime.startsWith('application/vnd.openxmlformats-officedocument') ||
    mime.startsWith('application/vnd.oasis.opendocument') ||
    mime.startsWith('application/vnd.apple.')
  ) {
    return true;
  }
  return DOC_EXTENSIONS.has(fileExtension(name).toLowerCase());
};

/**
 * 自动识别附件类型。
 * 「文件」入口不限 accept,靠这里按 mime(mime 缺失时按扩展名)分流:
 * 文档归 doc(50MB 上限),其余归 file(200MB 上限)。
 */
const detectAttachmentKind = (mime: string, name = ''): AttachmentKind => {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (isDocument(mime, name)) return 'doc';
  return 'file';
};

const humanFileSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const fileExtension = (name: string): string => {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toUpperCase() : '';
};

/**
 * 把附件解析成可直接用于 src / 下载的 URL。
 * 新数据直接用服务端直链 /api/attachments/<key>:服务端支持 Range 请求,
 * 视频可以边播边缓冲、拖动进度条,也不必把整个文件读进内存。
 * 旧数据(尚未迁移的 base64)继续用 dataUrl。
 */
function useAttachmentUrl(att: MemoAttachment): string | null {
  if (att.blobKey) return urlForKey(att.blobKey);
  return att.dataUrl ?? null;
}

const isAttachmentKind = (v: unknown): v is AttachmentKind =>
  v === 'image' ||
  v === 'video' ||
  v === 'audio' ||
  v === 'doc' ||
  v === 'file';

/**
 * 尽量修复而不是丢弃:只要核心字段(id/text/done/createdAt)完好就保留这条备忘,
 * 附件层单独逐项过滤并补齐缺失字段。否则一个坏附件会连带删掉整条备忘的
 * 文字、提醒时间和所有图片,而挂载即回写会让这次丢失不可逆。
 */
const reviveItem = (raw: unknown): MemoItem | null => {
  if (!raw || typeof raw !== 'object') return null;
  const it = raw as Record<string, unknown>;
  if (
    typeof it.id !== 'string' ||
    typeof it.text !== 'string' ||
    typeof it.done !== 'boolean' ||
    typeof it.createdAt !== 'number'
  ) {
    return null;
  }
  const item: MemoItem = {
    id: it.id,
    text: it.text,
    done: it.done,
    createdAt: it.createdAt,
  };
  if (typeof it.studentId === 'string' && it.studentId) {
    item.studentId = it.studentId;
  }
  if (typeof it.remindAt === 'string') item.remindAt = it.remindAt;
  if (Array.isArray(it.images)) {
    const imgs = it.images.filter((v): v is string => typeof v === 'string');
    if (imgs.length > 0) item.images = imgs;
  }
  if (Array.isArray(it.attachments)) {
    const atts = it.attachments
      .map(reviveAttachment)
      .filter((a): a is MemoAttachment => a !== null);
    if (atts.length > 0) item.attachments = atts;
  }
  return item;
};

/** 附件需要 blobKey(新)或 dataUrl(旧)之一才有内容,其余字段可补默认值 */
const reviveAttachment = (raw: unknown): MemoAttachment | null => {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  const blobKey = typeof a.blobKey === 'string' && a.blobKey ? a.blobKey : undefined;
  const dataUrl = typeof a.dataUrl === 'string' && a.dataUrl ? a.dataUrl : undefined;
  if (!blobKey && !dataUrl) return null;
  const mime = typeof a.mime === 'string' ? a.mime : 'application/octet-stream';
  const kind = isAttachmentKind(a.kind) ? a.kind : detectAttachmentKind(mime);
  return {
    id: typeof a.id === 'string' ? a.id : genId(),
    kind,
    name: typeof a.name === 'string' ? a.name : '附件',
    mime,
    size: typeof a.size === 'number' ? a.size : 0,
    blobKey,
    dataUrl,
  };
};

/** 从服务端数据(启动时已灌入 api/client 缓存)解析出备忘列表 */
const loadInitial = (): MemoItem[] => {
  const raw = getMemosRaw();
  if (!Array.isArray(raw)) return [];
  return raw.map(reviveItem).filter((it): it is MemoItem => it !== null);
};

/**
 * 乐观写:立即更新缓存并广播,再异步 PUT 到服务端。
 * 服务端写失败时 api/client 会回滚缓存、广播并弹窗,界面随之回到写入前的状态。
 *
 * 注意:服务端 PUT 是整份覆盖,而本组件的 items 已按当前学生过滤,
 * 所以写回前要把缓存里其他学生的备忘(以及还没认领的旧数据)原样并回去,
 * 否则一次保存就会把别的学生的备忘整批抹掉。
 */
const persist = (items: MemoItem[], studentId: string): boolean => {
  const raw = getMemosRaw();
  // 按 id 去重:本页 items 里的条目(含刚认领的旧数据)以本页版本为准,
  // 缓存里同 id 的旧版本不能跟着"别人的备忘"一起并回去,否则一次保存就翻倍
  const mineIds = new Set(items.map(it => it.id));
  const others = Array.isArray(raw)
    ? raw.filter(
        (m): m is Record<string, unknown> =>
          !!m &&
          typeof m === 'object' &&
          typeof m.id === 'string' &&
          !mineIds.has(m.id) &&
          !belongsToStudent(m, studentId),
      )
    : [];
  void pushMemos([...items, ...others]);
  return true;
};

const genId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const parseRemindAt = (raw: string): Date | null => {
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
};

const isOverdue = (raw: string): boolean => {
  const d = parseRemindAt(raw);
  return d !== null && d.getTime() < Date.now();
};

/** 单个已保存附件的展示:自行解析 URL,媒体加载失败时降级成可下载的文件行 */
function AttachmentView({
  att,
  onPreviewImage,
  onPreviewVideo,
  onRemove,
}: {
  att: MemoAttachment;
  /** 单张附件图片以图集形式打开;调用方决定 list 内容 */
  onPreviewImage: (src: string) => void;
  onPreviewVideo: (src: string, name: string) => void;
  onRemove: () => void;
}) {
  const url = useAttachmentUrl(att);
  const [mediaFailed, setMediaFailed] = useState(false);

  const download = () => {
    // 服务端直链带 ?download=1 时会下发 Content-Disposition,中文文件名也不会丢
    const href = att.blobKey ? downloadUrlForKey(att.blobKey) : url;
    if (!href) return;
    const a = document.createElement('a');
    a.href = href;
    a.download = att.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const meta = `${fileExtension(att.name) || KIND_LABELS[att.kind]} · ${humanFileSize(att.size)}`;
  const asMedia = !mediaFailed && !!url;

  return (
    <li className="memo-item-attachment">
      {!url ? (
        <div className="memo-item-file memo-item-file-loading">
          <span className={`memo-att-icon memo-att-icon-${att.kind}`}>
            <SvgIcon name={KIND_ICONS[att.kind]} size={16} />
          </span>
          <span className="memo-att-info">
            <span className="memo-att-name">{att.name}</span>
            <span className="memo-att-meta">读取中…</span>
          </span>
        </div>
      ) : att.kind === 'video' && asMedia ? (
        <button
          type="button"
          className="memo-item-video-thumb"
          onClick={() => onPreviewVideo(url, att.name)}
          title={`播放「${att.name}」`}
        >
          {/* #t=0.1 触发浏览器抓取首帧作为静态缩略图,不会自动播放 */}
          <video
            className="memo-item-video-thumb-media"
            src={`${url}#t=0.1`}
            preload="metadata"
            muted
            playsInline
            onError={() => setMediaFailed(true)}
          />
          <span className="memo-item-video-thumb-play" aria-hidden>
            <SvgIcon name="play" size={22} />
          </span>
          <span className="memo-item-video-thumb-name">
            <SvgIcon name="videoframe" size={12} />
            <span>{att.name}</span>
          </span>
        </button>
      ) : att.kind === 'audio' && asMedia ? (
        <MemoAudioPlayer
          src={url}
          name={att.name}
          onError={() => setMediaFailed(true)}
        />
      ) : att.kind === 'image' && asMedia ? (
        <button
          type="button"
          className="memo-item-image-btn memo-item-attachment-image"
          onClick={() => onPreviewImage(url)}
          title={att.name}
        >
          <img src={url} alt={att.name} onError={() => setMediaFailed(true)} />
        </button>
      ) : (
        // 兜底:任何附件至少可以下载,不会出现既看不到内容也取不出来的死路
        <button
          type="button"
          className="memo-item-file"
          onClick={download}
          title={`下载「${att.name}」`}
        >
          <span className={`memo-att-icon memo-att-icon-${att.kind}`}>
            <SvgIcon name={KIND_ICONS[att.kind]} size={16} />
          </span>
          <span className="memo-att-info">
            <span className="memo-att-name">{att.name}</span>
            <span className="memo-att-meta">
              {mediaFailed ? `无法播放 · ${meta}` : meta}
            </span>
          </span>
          {/* 这个按钮的动作是下载,用下载图标而不是无关的装饰图形 */}
          <SvgIcon name="download" size={14} />
        </button>
      )}
      <button
        type="button"
        className="memo-item-image-remove"
        onClick={onRemove}
        aria-label="删除该附件"
        title="删除该附件"
      >
        ×
      </button>
    </li>
  );
}

export default function MemoCard({ studentId }: { studentId: string }) {
  // 全量备忘(含其他学生的),回写时靠它做合并,不能只 PUT 本页过滤后的列表
  const [items, setItems] = useState<MemoItem[]>(loadInitial);
  // 首次渲染前的学生 ID,用来判断 legacy 认领是否真的改了数据
  const initialStudentRef = useRef(studentId);
  const [input, setInput] = useState('');
  const [remindInput, setRemindInput] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  // 图片预览:支持图集(item.images 数组内左右切换) —— list 为 1 张时表示单张预览
  const [preview, setPreview] = useState<{ list: string[]; index: number } | null>(null);
  const [previewVideo, setPreviewVideo] = useState<{ src: string; name: string } | null>(null);
  // 正在编辑的备忘 id + 草稿文本;null 表示无编辑中的项
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const editingTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  // 编辑态时把 textarea 高度贴合内容(考虑软换行),避免用固定 rows 导致大段文本被截
  useLayoutEffect(() => {
    const el = editingTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [editing?.text]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const audioInputRef = useRef<HTMLInputElement>(null);
  const anyFileInputRef = useRef<HTMLInputElement>(null);

  // 自动保存:不再有"暂存队列 + 添加按钮",内容满足触发条件即存为一条备忘。
  // extra 是调用时已就绪的媒体(图片/附件);remindOverride 供时间选择器确认时用,
  // 那一刻 remindInput 状态还没更新
  const flushComposer = useCallback(
    (extra?: {
      images?: string[];
      attachments?: MemoAttachment[];
      remindOverride?: string;
    }) => {
      const text = input.trim();
      const images = extra?.images ?? [];
      const attachments = extra?.attachments ?? [];
      const remind = extra?.remindOverride ?? remindInput;
      // 一条备忘必须有实际内容(文字 / 图片 / 附件);只设了提醒时间不成条,
      // 留在输入区合并进下一条有内容的备忘
      if (!text && images.length === 0 && attachments.length === 0) return;
      setItems(prev => [
        {
          id: genId(),
          text: text.slice(0, MAX_TEXT_LEN),
          done: false,
          createdAt: Date.now(),
          remindAt: remind || undefined,
          images: images.length > 0 ? [...images] : undefined,
          attachments: attachments.length > 0 ? [...attachments] : undefined,
          studentId,
        },
        ...prev,
      ]);
      setInput('');
      setRemindInput('');
    },
    [input, remindInput, studentId],
  );
  // 录音停止 / 文件选择在旧的渲染里创建,是长生命周期回调,统一经 ref 读最新实现
  const flushRef = useRef(flushComposer);
  flushRef.current = flushComposer;

  // 点时间选择器会让 textarea 失焦触发 blur,但用户意图是"设完时间一起存",
  // pointerdown 先打此标记,blur 跳过这次自动保存,确认时文字+提醒合并成一条备忘
  const skipBlurFlushRef = useRef(false);

  const handleRemindChange = (v: string) => {
    setRemindInput(v);
    if (v && input.trim()) flushComposer({ remindOverride: v });
  };

  const firstRenderRef = useRef(true);
  // 标记"这批 items 来自服务端"(别的设备改了备忘,轮询同步过来),
  // 这种情况不能再回写一次,否则会变成写-读-写的循环
  const fromServerRef = useRef(false);
  // 上一次"在用"的附件 key 集合,用来判断本次 items 变化是否真的移除了附件,
  // 只有移除了才需要跑服务端孤儿回收(见下)
  const prevUsedRef = useRef<Set<string>>(new Set());

  // 别的设备/别的浏览器改了备忘时,api/client 的轮询会广播这个事件;
  // 写入失败回滚时也会广播,界面随之回到写入前的状态
  useEffect(() => {
    const onExternal = () => {
      fromServerRef.current = true;
      setItems(loadInitial());
    };
    window.addEventListener(MEMO_UPDATED_EVENT, onExternal);
    return () => window.removeEventListener(MEMO_UPDATED_EVENT, onExternal);
  }, []);

  // 把没有 studentId 的旧备忘认领给当前学生:只在内存里打标记,
  // 真正落盘要等下一次用户改动(见 persist effect 的 legacyOnly 判断)
  useEffect(() => {
    setItems(prev => {
      if (!prev.some(it => it.studentId === undefined)) return prev;
      return prev.map(it =>
        it.studentId === undefined ? { ...it, studentId } : it,
      );
    });
  }, [studentId]);

  useEffect(() => {
    // 当前所有"在用"的附件 key:备忘里引用的。自动保存后没有"已传未提交"的队列,
    // 附件落盘与写入 items 在同一批状态更新里完成,不存在被误 prune 的窗口
    const used = new Set<string>();
    for (const it of items) {
      for (const att of it.attachments ?? []) {
        if (att.blobKey) used.add(att.blobKey);
      }
    }

    // 挂载首帧不回写:此时 items 只是读取结果,若读取有任何降级,
    // 立即写回会把原始数据永久覆盖掉
    if (firstRenderRef.current) {
      firstRenderRef.current = false;
      prevUsedRef.current = used;
      return;
    }
    if (fromServerRef.current) {
      fromServerRef.current = false;
      prevUsedRef.current = used;
      return;
    }
    // legacy 认领只是给旧备忘打上当前学生的 studentId,内容没变,
    // 不值得为它写一次盘;等用户真正改动时再连同认领一起落盘
    const legacyOnly =
      items.every(it => it.studentId === studentId) &&
      initialStudentRef.current !== studentId;
    if (legacyOnly) {
      prevUsedRef.current = used;
      return;
    }
    persist(items, studentId);
    // 只有确实移除了附件(上一次在用、这次不在用)才跑服务端孤儿回收。
    // 勾选待办、改文字、改提醒时间这类不动附件的改动占绝大多数,没必要每次都扫一遍
    let removed = false;
    for (const key of prevUsedRef.current) {
      if (!used.has(key)) {
        removed = true;
        break;
      }
    }
    prevUsedRef.current = used;
    if (removed) void pruneOrphans(used);
  }, [items, studentId]);

  // 把旧的 base64 附件迁移到 IndexedDB:腾出 localStorage 空间,
  // 也让这些附件享受 Object URL 的流式播放
  useEffect(() => {
    if (!isSupported()) return;
    const legacy = items.some(it =>
      (it.attachments ?? []).some(a => !a.blobKey && a.dataUrl),
    );
    if (!legacy) return;
    let cancelled = false;
    (async () => {
      const migrated = await Promise.all(
        items.map(async it => {
          if (!it.attachments?.some(a => !a.blobKey && a.dataUrl)) return it;
          const atts = await Promise.all(
            it.attachments.map(async att => {
              if (att.blobKey || !att.dataUrl) return att;
              try {
                const blob = await (await fetch(att.dataUrl)).blob();
                const blobKey = `${genId()}-${att.name}`;
                await putBlob(blobKey, blob);
                return { ...att, blobKey, dataUrl: undefined };
              } catch {
                return att; // 迁移失败保留原样,下次再试
              }
            }),
          );
          return { ...it, attachments: atts };
        }),
      );
      if (!cancelled) setItems(migrated);
    })();
    return () => {
      cancelled = true;
    };
    // 只在挂载后跑一次;迁移完成会写回 items,不需要再次触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!preview && !previewVideo) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPreview(null);
        setPreviewVideo(null);
        return;
      }
      // 图片预览时:方向键切换上一张 / 下一张
      if (!preview || preview.list.length <= 1) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPreview(p =>
          p ? { ...p, index: (p.index - 1 + p.list.length) % p.list.length } : p,
        );
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPreview(p =>
          p ? { ...p, index: (p.index + 1) % p.list.length } : p,
        );
      }
    };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [preview, previewVideo]);

  // 图片一次选择直接存为一条备忘:先压缩再落盘,超出 MAX_IMAGES 的部分提示后跳过
  const handleUploadFiles = useCallback(
    async (files: FileList | null) => {
      if (!files || files.length === 0) return;
      const all = Array.from(files);
      const picked = all.slice(0, MAX_IMAGES);
      const skipped: string[] = all.slice(MAX_IMAGES).map(f => f.name);

      setUploading(true);
      try {
        const nextImages: string[] = [];
        for (const file of picked) {
          if (!file.type.startsWith('image/')) {
            skipped.push(`${file.name}(不是图片)`);
            continue;
          }
          // 单个文件失败只跳过它,不连带丢弃前面已处理成功的
          try {
            nextImages.push(
              await compressImage(file, {
                maxSize: 1200,
                targetMaxBytes: 220 * 1024,
              }),
            );
          } catch (e) {
            skipped.push(
              `${file.name}(${e instanceof Error ? e.message : '处理失败'})`,
            );
          }
        }
        if (nextImages.length > 0) {
          flushRef.current({ images: nextImages });
        }
        if (skipped.length > 0) {
          window.alert(`以下文件未添加:\n${skipped.join('\n')}`);
        }
      } finally {
        setUploading(false);
      }
    },
    [],
  );

  // 附件一次选择直接存为一条备忘;「文件」入口不传 forceKind,类型自动识别
  const handleUploadAttachments = useCallback(
    async (files: FileList | null, forceKind?: AttachmentKind) => {
      if (!files || files.length === 0) return;
      const all = Array.from(files);
      const picked = all.slice(0, MAX_ATTACHMENTS);
      const skipped: string[] = all.slice(MAX_ATTACHMENTS).map(f => f.name);

      setUploadingAttachment(true);
      try {
        const next: MemoAttachment[] = [];
        for (const file of picked) {
          const detected = detectAttachmentKind(file.type, file.name);
          // 图片/视频/音频入口必须与真实 mime 一致:accept 只是选择器提示,
          // 用户切到"所有文件"就能绕过,否则大文件会被当音频无上限读入内存
          if (forceKind && detected !== forceKind) {
            skipped.push(`${file.name}(不是${KIND_LABELS[forceKind]}文件)`);
            continue;
          }
          // 「文件」入口不传 forceKind,完全交给自动识别
          const kind = forceKind ?? detected;
          const limit = SIZE_LIMITS[kind];
          if (limit > 0 && file.size > limit) {
            skipped.push(
              `${file.name}(${humanFileSize(file.size)},超过 ${Math.round(limit / MB)}MB 上限)`,
            );
            continue;
          }
          try {
            // 图片附件:相机原图这类大图先做保清晰度压缩(缩到最长边 2048、转 JPEG),
            // 体积从几 MB 降到几百 KB,GIF 动图/已够小的图会原样返回;
            // 视频/音频/文档不动。压缩后落盘的是新 File(名字/mime 都已随之更新)
            const stored =
              kind === 'image' ? await compressImageAttachment(file) : file;
            // 直接把 File(本身就是 Blob)流式落盘:不做 base64 转换,
            // 既没有 33% 膨胀,也不用把整个文件读成 JS 字符串占内存
            const blobKey = `${genId()}-${stored.name}`;
            await putBlob(blobKey, stored);
            next.push({
              id: genId(),
              kind,
              name: stored.name,
              mime: stored.type || file.type || 'application/octet-stream',
              size: stored.size,
              blobKey,
            });
          } catch (e) {
            skipped.push(
              `${file.name}(${e instanceof Error ? e.message : '保存失败'})`,
            );
          }
        }
        if (next.length > 0) {
          flushRef.current({ attachments: next });
        }
        if (skipped.length > 0) {
          window.alert(`以下文件未添加:\n${skipped.join('\n')}`);
        }
      } finally {
        setUploadingAttachment(false);
      }
    },
    [],
  );

  /* ---------- 在线录音 ---------- */

  const [recSupported] = useState(recorderSupported);
  const [recState, setRecState] = useState<
    'idle' | 'requesting' | 'recording' | 'saving'
  >('idle');
  const [recSeconds, setRecSeconds] = useState(0);
  const recRecorderRef = useRef<MediaRecorder | null>(null);
  const recStreamRef = useRef<MediaStream | null>(null);
  const recChunksRef = useRef<Blob[]>([]);
  const recTimerRef = useRef<number | null>(null);
  const recAutoStopRef = useRef<number | null>(null);
  // 取消时置 true:onstop 里丢弃分片,不落盘
  const recDiscardRef = useRef(false);
  const recMimeRef = useRef('');
  const recExtRef = useRef('audio');
  // 世代号:取消 / 卸载后让进行中的 startRecording 作废,
  // 否则麦克风授权回调晚回来会把录音"复活"
  const recGenRef = useRef(0);

  // 离开备忘页时直接停掉并丢弃:录到一半人已经走了,保存下来也看不到结果
  useEffect(
    () => () => {
      recGenRef.current += 1;
      if (recTimerRef.current !== null) {
        window.clearInterval(recTimerRef.current);
      }
      if (recAutoStopRef.current !== null) {
        window.clearTimeout(recAutoStopRef.current);
      }
      recStreamRef.current?.getTracks().forEach(t => t.stop());
      const rec = recRecorderRef.current;
      if (rec && rec.state !== 'inactive') {
        recDiscardRef.current = true;
        try {
          rec.stop();
        } catch {
          /* ignore */
        }
      }
    },
    [],
  );

  const clearRecTimers = () => {
    if (recTimerRef.current !== null) {
      window.clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
    if (recAutoStopRef.current !== null) {
      window.clearTimeout(recAutoStopRef.current);
      recAutoStopRef.current = null;
    }
  };

  const finishRecording = async () => {
    clearRecTimers();
    recStreamRef.current?.getTracks().forEach(t => t.stop());
    recStreamRef.current = null;
    recRecorderRef.current = null;
    const discard = recDiscardRef.current;
    const chunks = recChunksRef.current;
    recChunksRef.current = [];
    recDiscardRef.current = false;
    if (discard) {
      setRecState('idle');
      setRecSeconds(0);
      return;
    }
    const blob = new Blob(chunks, {
      type: recMimeRef.current || chunks[0]?.type || '',
    });
    if (!blob.type.startsWith('audio/') || blob.size === 0) {
      window.alert('没有录到声音,请再试一次');
      setRecState('idle');
      setRecSeconds(0);
      return;
    }
    setRecState('saving');
    try {
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const name = `录音 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}.${recExtRef.current}`;
      // 录音直接落盘并存为一条备忘,不再经过"待上传队列"
      const blobKey = `${genId()}-${name}`;
      await putBlob(blobKey, blob);
      flushRef.current({
        attachments: [
          {
            id: genId(),
            kind: 'audio',
            name,
            mime: blob.type,
            size: blob.size,
            blobKey,
          },
        ],
      });
    } catch (e) {
      window.alert(
        `录音保存失败:${e instanceof Error ? e.message : '未知错误'}`,
      );
    } finally {
      setRecState('idle');
      setRecSeconds(0);
    }
  };

  const stopRecording = (discard: boolean) => {
    recDiscardRef.current = discard;
    const rec = recRecorderRef.current;
    if (rec && rec.state !== 'inactive') {
      rec.stop();
      return;
    }
    // 还没在录(等待授权 / 已结束):抬世代号作废在途的 startRecording 并复位
    recGenRef.current += 1;
    recStreamRef.current?.getTracks().forEach(t => t.stop());
    recStreamRef.current = null;
    recChunksRef.current = [];
    clearRecTimers();
    setRecState('idle');
    setRecSeconds(0);
  };

  const startRecording = async () => {
    if (recState !== 'idle') return;
    const gen = ++recGenRef.current;
    setRecState('requesting');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      if (gen !== recGenRef.current) return;
      setRecState('idle');
      const name = e instanceof DOMException ? e.name : '';
      window.alert(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? '没有获得麦克风权限,请在浏览器的网站设置里允许麦克风后再录'
          : name === 'NotFoundError' || name === 'OverconstrainedError'
            ? '没有检测到麦克风,无法录音'
            : `录音启动失败:${e instanceof Error ? e.message : '未知错误'}`,
      );
      return;
    }
    if (gen !== recGenRef.current) {
      // 等待授权期间用户已点了取消:关掉刚拿到的麦克风直接退出
      stream.getTracks().forEach(t => t.stop());
      return;
    }
    recStreamRef.current = stream;
    recChunksRef.current = [];
    recDiscardRef.current = false;
    const pick = pickRecorderMime();
    let rec: MediaRecorder;
    try {
      rec = pick
        ? new MediaRecorder(stream, { mimeType: pick.mime })
        : new MediaRecorder(stream);
    } catch {
      stream.getTracks().forEach(t => t.stop());
      recStreamRef.current = null;
      setRecState('idle');
      window.alert('当前浏览器不支持录音,请改用「音频」上传');
      return;
    }
    recMimeRef.current = rec.mimeType || pick?.mime || '';
    recExtRef.current = extFromMime(recMimeRef.current);
    recRecorderRef.current = rec;
    rec.ondataavailable = e => {
      if (e.data && e.data.size > 0) recChunksRef.current.push(e.data);
    };
    rec.onstop = () => void finishRecording();
    rec.onerror = () => {
      recDiscardRef.current = true;
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    };
    try {
      rec.start(250);
    } catch (e) {
      // start() 同步抛异常(如麦克风轨已结束)若不接住,界面会永久卡在"等待授权"
      recRecorderRef.current = null;
      stream.getTracks().forEach(t => t.stop());
      recStreamRef.current = null;
      setRecState('idle');
      window.alert(`录音启动失败:${e instanceof Error ? e.message : '未知错误'}`);
      return;
    }
    setRecSeconds(0);
    setRecState('recording');
    const startedAt = Date.now();
    recTimerRef.current = window.setInterval(() => {
      setRecSeconds(
        Math.min(MAX_RECORD_SECONDS, Math.floor((Date.now() - startedAt) / 1000)),
      );
    }, 500);
    recAutoStopRef.current = window.setTimeout(
      () => stopRecording(false),
      MAX_RECORD_SECONDS * 1000,
    );
  };

  const toggle = useCallback((id: string) => {
    setItems(prev => prev.map(it => (it.id === id ? { ...it, done: !it.done } : it)));
  }, []);

  const remove = useCallback((id: string) => {
    setItems(prev => prev.filter(it => it.id !== id));
  }, []);

  const updateText = useCallback((id: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return; // 空文字不落盘,由 UI 层引导用户取消或重填
    setItems(prev =>
      prev.map(it => (it.id === id ? { ...it, text: trimmed } : it)),
    );
  }, []);

  const setRemind = useCallback((id: string, value: string) => {
    setItems(prev =>
      prev.map(it =>
        it.id === id ? { ...it, remindAt: value || undefined } : it,
      ),
    );
  }, []);

  const removeImageFromItem = useCallback(
    (id: string, imgIdx: number) => {
      setItems(prev =>
        prev.map(it => {
          if (it.id !== id) return it;
          const nextImgs = (it.images ?? []).filter((_, i) => i !== imgIdx);
          return {
            ...it,
            images: nextImgs.length > 0 ? nextImgs : undefined,
          };
        }),
      );
    },
    [],
  );

  const removeAttachmentFromItem = useCallback(
    (id: string, attId: string) => {
      setItems(prev =>
        prev.map(it => {
          if (it.id !== id) return it;
          const next = (it.attachments ?? []).filter(a => a.id !== attId);
          return {
            ...it,
            attachments: next.length > 0 ? next : undefined,
          };
        }),
      );
    },
    [],
  );

  const clearDone = useCallback(() => {
    // 只清当前学生的已完成项,别的学生勾掉的备忘不归这里管
    setItems(prev =>
      prev.filter(it => !it.done || !belongsToStudent(it, studentId)),
    );
  }, [studentId]);

  // 只展示当前学生的备忘(含未认领的旧数据);items 本身保持全量,回写要靠它合并
  const sorted = useMemo(
    () =>
      items
        .filter(it => belongsToStudent(it, studentId))
        .sort((a, b) => {
          if (a.done !== b.done) return a.done ? 1 : -1;
          const aRemind = a.remindAt ? new Date(a.remindAt).getTime() : Infinity;
          const bRemind = b.remindAt ? new Date(b.remindAt).getTime() : Infinity;
          if (aRemind !== bRemind) return aRemind - bRemind;
          return b.createdAt - a.createdAt;
        }),
    [items, studentId],
  );

  // 进度统计只算当前学生的备忘,不能把别的学生也算进"已完成 x / y"
  const total = sorted.length;
  const done = sorted.filter(it => it.done).length;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);

  return (
    <section className="memo-card">
      <header className="memo-header">
        <h2 className="section-title">
          <span className="section-title-icon">
            <SvgIcon name="notebook" size={20} />
          </span>
          备忘
        </h2>
        <div className="memo-actions">
          {total > 0 && (
            <span className="memo-progress-text">
              已完成 {done} / {total}
            </span>
          )}
          {done > 0 && (
            <button className="memo-clear" type="button" onClick={clearDone}>
              清除已完成
            </button>
          )}
        </div>
      </header>

      <form
        className="memo-form"
        onSubmit={e => {
          e.preventDefault();
          flushComposer();
        }}
      >
        {/* 输入区:无边框灰底整块,右下角放字数;失焦即自动保存 */}
        <div className="memo-composer">
          <textarea
            className="memo-input"
            rows={2}
            value={input}
            onChange={e => setInput(e.target.value)}
            onFocus={() => {
              // 清掉可能残留的跳过标记,别误吞这一次自动保存
              skipBlurFlushRef.current = false;
            }}
            onBlur={() => {
              // 点输入框以外即自动保存;点时间选择器的那次除外(确认时合并保存)
              if (skipBlurFlushRef.current) {
                skipBlurFlushRef.current = false;
                return;
              }
              flushComposer();
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                flushComposer();
              }
            }}
            placeholder="添加一条备忘,例如:记得带作业本"
            maxLength={MAX_TEXT_LEN}
          />
          <span className="memo-composer-count">
            {input.length}/{MAX_TEXT_LEN}
          </span>
        </div>

        {/* 工具条:左侧 icon 在上文字在下的竖排按钮,右侧时间;
            录音期间左侧整组按钮换成录音状态条,避免录音中再触发其他上传 */}
        <div className="memo-toolbar">
          {recState !== 'idle' ? (
            <div className="memo-recbar" role="status">
              <span
                className={`memo-recbar-dot${recState === 'recording' ? ' memo-recbar-dot-on' : ''}`}
                aria-hidden
              />
              <span className="memo-recbar-time">{fmtRecTime(recSeconds)}</span>
              <span className="memo-recbar-hint">
                {recState === 'requesting'
                  ? '等待麦克风授权…'
                  : recState === 'saving'
                    ? '正在保存录音…'
                    : `录音中 · 最长 ${MAX_RECORD_SECONDS / 60} 分钟`}
              </span>
              <span className="memo-recbar-actions">
                <button
                  type="button"
                  className="memo-recbar-btn"
                  onClick={() => stopRecording(true)}
                  disabled={recState === 'saving'}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="memo-recbar-btn memo-recbar-btn-stop"
                  onClick={() => stopRecording(false)}
                  disabled={recState === 'saving'}
                >
                  停止
                </button>
              </span>
            </div>
          ) : (
            <div className="memo-tool-group">
              <button
                type="button"
                className="memo-tool"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading}
                title="上传图片"
              >
                <span className="memo-tool-icon">
                  <SvgIcon name="picture" size={20} />
                </span>
                <span className="memo-tool-text">
                  {uploading ? '处理中' : '图片'}
                </span>
              </button>
              <button
                type="button"
                className="memo-tool"
                onClick={() => videoInputRef.current?.click()}
                disabled={uploadingAttachment}
                title="上传视频"
              >
                <span className="memo-tool-icon">
                  <SvgIcon name="videoframe" size={20} />
                </span>
                <span className="memo-tool-text">视频</span>
              </button>
              <button
                type="button"
                className="memo-tool"
                onClick={() => audioInputRef.current?.click()}
                disabled={uploadingAttachment}
                title="上传音频"
              >
                <span className="memo-tool-icon">
                  <SvgIcon name="audiowave" size={20} />
                </span>
                <span className="memo-tool-text">音频</span>
              </button>
              {/* 在线录音:仅安全上下文(https / localhost)渲染,http 直连时浏览器本来就禁麦 */}
              {recSupported && (
                <button
                  type="button"
                  className="memo-tool"
                  onClick={() => void startRecording()}
                  disabled={uploadingAttachment}
                  title="在线录音"
                >
                  <span className="memo-tool-icon">
                    <SvgIcon name="mic" size={20} />
                  </span>
                  <span className="memo-tool-text">录音</span>
                </button>
              )}
              {/* 文档与其他文件合并为一个入口,类型由 detectAttachmentKind 自动识别 */}
              <button
                type="button"
                className="memo-tool"
                onClick={() => anyFileInputRef.current?.click()}
                disabled={uploadingAttachment}
                title="上传文件"
              >
                <span className="memo-tool-icon">
                  <SvgIcon name="paperclip" size={20} />
                </span>
                <span className="memo-tool-text">文件</span>
              </button>
            </div>
          )}

          <div className="memo-toolbar-right">
            <span className="memo-toolbar-divider" />
            {/* pointerdown 先于 textarea 失焦:标记跳过这次 blur 自动保存,
                选择器确认时由 handleRemindChange 把文字+提醒合并成一条备忘 */}
            <span
              className="memo-toolbar-remind"
              onPointerDownCapture={() => {
                skipBlurFlushRef.current = true;
              }}
            >
              <DateTimePicker
                value={remindInput}
                onChange={handleRemindChange}
                placeholder="时间"
                tone="joy"
                icon="alarm"
                iconSize={18}
              />
            </span>
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={e => {
            handleUploadFiles(e.target.files);
            if (e.target) e.target.value = '';
          }}
        />
        <input
          ref={videoInputRef}
          type="file"
          accept={VIDEO_ACCEPT}
          multiple
          hidden
          onChange={e => {
            handleUploadAttachments(e.target.files, 'video');
            if (e.target) e.target.value = '';
          }}
        />
        <input
          ref={audioInputRef}
          type="file"
          accept={AUDIO_ACCEPT}
          multiple
          hidden
          onChange={e => {
            handleUploadAttachments(e.target.files, 'audio');
            if (e.target) e.target.value = '';
          }}
        />
        {/* 任意文件:不限 accept,类型与大小上限按 mime / 扩展名自动判定 */}
        <input
          ref={anyFileInputRef}
          type="file"
          multiple
          hidden
          onChange={e => {
            handleUploadAttachments(e.target.files);
            if (e.target) e.target.value = '';
          }}
        />
      </form>

      {total > 0 && (
        <div className="memo-progress">
          <div className="memo-progress-fill" style={{ width: `${percent}%` }} />
        </div>
      )}

      {total === 0 ? (
        <p className="memo-empty">还没有备忘事项,先加一条吧</p>
      ) : (
        <ul className="memo-items">
          {sorted.map(item => {
            const overdue = item.remindAt && !item.done && isOverdue(item.remindAt);
            const imgs = item.images ?? [];
            return (
              <li
                key={item.id}
                className={`memo-item${item.done ? ' memo-item-done' : ''}${overdue ? ' memo-item-overdue' : ''}`}
              >
                {editing?.id === item.id ? (
                  <div className="memo-toggle memo-toggle-editing">
                    <button
                      type="button"
                      className={`memo-check memo-check-standalone${item.done ? ' checked' : ''}`}
                      onClick={() => toggle(item.id)}
                      aria-pressed={item.done}
                      aria-label={item.done ? '取消完成' : '标记完成'}
                    >
                      {item.done && (
                        <svg
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden
                        >
                          <polyline points="4 12 10 18 20 6" />
                        </svg>
                      )}
                    </button>
                    <textarea
                      ref={editingTextareaRef}
                      className="memo-text-input"
                      autoFocus
                      rows={1}
                      value={editing.text}
                      onChange={e =>
                        setEditing({ id: item.id, text: e.target.value })
                      }
                      onKeyDown={e => {
                        // Enter 保存;Shift+Enter 换行;Esc 取消
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          updateText(item.id, editing.text);
                          setEditing(null);
                        } else if (e.key === 'Escape') {
                          setEditing(null);
                        }
                      }}
                      onBlur={() => {
                        updateText(item.id, editing.text);
                        setEditing(null);
                      }}
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    className="memo-toggle"
                    onClick={() => toggle(item.id)}
                    aria-pressed={item.done}
                  >
                    <span className={`memo-check${item.done ? ' checked' : ''}`}>
                      {item.done && (
                        <svg
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden
                        >
                          <polyline points="4 12 10 18 20 6" />
                        </svg>
                      )}
                    </span>
                    <span className="memo-text-block">
                      <span className="memo-text">{item.text}</span>
                    </span>
                  </button>
                )}
                {imgs.length > 0 && (
                  <div className="memo-item-images" data-count={imgs.length}>
                    {imgs.map((src, idx) => (
                      <div className="memo-item-image" key={idx}>
                        <button
                          type="button"
                          className="memo-item-image-btn"
                          onClick={() => setPreview({ list: imgs, index: idx })}
                        >
                          <img src={src} alt={`备忘图 ${idx + 1}`} />
                        </button>
                        <button
                          type="button"
                          className="memo-item-image-remove"
                          onClick={() => removeImageFromItem(item.id, idx)}
                          aria-label="删除该图片"
                          title="删除该图片"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {(item.attachments ?? []).length > 0 && (
                  <ul className="memo-item-attachments">
                    {(item.attachments ?? []).map(att => (
                      <AttachmentView
                        key={att.id}
                        att={att}
                        onPreviewImage={src =>
                          setPreview({ list: [src], index: 0 })
                        }
                        onPreviewVideo={(src, name) => setPreviewVideo({ src, name })}
                        onRemove={() =>
                          removeAttachmentFromItem(item.id, att.id)
                        }
                      />
                    ))}
                  </ul>
                )}
                <div className="memo-time-edit">
                  <DateTimePicker
                    value={item.remindAt ?? ''}
                    onChange={v => setRemind(item.id, v)}
                    placeholder="时间"
                    tone={overdue ? 'joy' : 'grape'}
                    icon="alarm"
                    iconSize={18}
                  />
                </div>
                <button
                  type="button"
                  className="memo-edit"
                  onClick={() =>
                    setEditing({ id: item.id, text: item.text })
                  }
                  aria-label="编辑"
                  title="编辑"
                >
                  <SvgIcon name="pencil" size={14} />
                </button>
                <button
                  type="button"
                  className="memo-remove"
                  onClick={() => remove(item.id)}
                  aria-label="删除"
                  title="删除"
                >
                  <SvgIcon name="trash" size={15} />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {preview &&
        createPortal(
          (() => {
            const total = preview.list.length;
            const src = preview.list[preview.index];
            const goPrev = () =>
              setPreview(p =>
                p ? { ...p, index: (p.index - 1 + p.list.length) % p.list.length } : p,
              );
            const goNext = () =>
              setPreview(p =>
                p ? { ...p, index: (p.index + 1) % p.list.length } : p,
              );
            // 触屏 swipe:touchstart 记录起点,touchend 判断 delta
            let touchStartX: number | null = null;
            const onTouchStart = (e: React.TouchEvent) => {
              touchStartX = e.touches[0]?.clientX ?? null;
            };
            const onTouchEnd = (e: React.TouchEvent) => {
              if (touchStartX == null || total <= 1) return;
              const dx = (e.changedTouches[0]?.clientX ?? touchStartX) - touchStartX;
              touchStartX = null;
              // 40px 阈值:小抖动不算切换
              if (dx > 40) goPrev();
              else if (dx < -40) goNext();
            };
            return (
              <div
                className="memo-preview-backdrop"
                role="dialog"
                aria-modal="true"
                aria-label="图片预览"
                onClick={() => setPreview(null)}
              >
                <div
                  className="memo-preview-stage"
                  onClick={e => e.stopPropagation()}
                  onTouchStart={onTouchStart}
                  onTouchEnd={onTouchEnd}
                >
                  <img
                    src={src}
                    alt={`预览大图 ${preview.index + 1}/${total}`}
                    className="memo-preview-image"
                  />
                  {total > 1 && (
                    <>
                      <button
                        type="button"
                        className="memo-preview-nav memo-preview-nav-prev"
                        onClick={goPrev}
                        aria-label="上一张"
                      >
                        ‹
                      </button>
                      <button
                        type="button"
                        className="memo-preview-nav memo-preview-nav-next"
                        onClick={goNext}
                        aria-label="下一张"
                      >
                        ›
                      </button>
                      <div className="memo-preview-counter">
                        {preview.index + 1} / {total}
                      </div>
                    </>
                  )}
                </div>
                <button
                  type="button"
                  className="memo-preview-close"
                  onClick={() => setPreview(null)}
                  aria-label="关闭"
                >
                  ×
                </button>
              </div>
            );
          })(),
          document.body,
        )}

      {previewVideo &&
        createPortal(
          <div
            className="memo-preview-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="视频预览"
            onClick={() => setPreviewVideo(null)}
          >
            <div
              className="memo-preview-video-shell"
              onClick={e => e.stopPropagation()}
            >
              <MemoVideoPlayer
                src={previewVideo.src}
                name={previewVideo.name}
              />
            </div>
            <button
              type="button"
              className="memo-preview-close"
              onClick={() => setPreviewVideo(null)}
              aria-label="关闭"
            >
              ×
            </button>
          </div>,
          document.body,
        )}
    </section>
  );
}
