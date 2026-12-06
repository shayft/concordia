import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Icon, type IconName } from './icons.tsx';

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
/** Timestamps in the Chinese UI read the same whatever language the browser is set to. */
export function formatTime(time: number | string | Date) {
  return timeFormat.format(new Date(time));
}

export function Notice({ error, message }: { error?: string; message?: string }) {
  return error ? (
    <div className="notice error" role="alert">
      <Icon name="alert" />
      <p>{error}</p>
    </div>
  ) : message ? (
    <div className="notice success" role="status">
      <Icon name="checkCircle" />
      <p>{message}</p>
    </div>
  ) : null;
}

export function Empty({ children, icon = 'box' }: { children: ReactNode; icon?: IconName }) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Icon name={icon} />
      </span>
      <div className="empty-body">{children}</div>
    </div>
  );
}

export function PageHeader({
  title,
  description,
  eyebrow,
  children,
}: {
  title: string;
  description?: ReactNode;
  eyebrow?: string;
  children?: ReactNode;
}) {
  return (
    <header className="page-title">
      <div className="page-heading">
        {eyebrow && <span className="eyebrow">{eyebrow}</span>}
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {children && <div className="actions page-actions">{children}</div>}
    </header>
  );
}

/** Coloured initial for a member or agent. The letter is drawn by CSS so it never enters text content. */
export function Avatar({ id, name, size }: { id?: string; name?: string; size?: 'sm' | 'lg' }) {
  const label = (name || id || '?').trim() || '?';
  let hash = 0;
  for (const ch of id || label) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return (
    <span
      className={'avatar hue-' + (hash % 8) + (size ? ' ' + size : '')}
      data-initial={Array.from(label)[0]?.toUpperCase()}
      aria-hidden="true"
    />
  );
}

/** Codex precheck: the user's own MCP servers that this call disables by name. */
export function DisabledMcpServers({ names }: { names?: readonly string[] }) {
  return names?.length ? (
    <p className="help">本次调用停用本机 Codex 配置的 MCP 服务器：{names.join('、')}。原生配置文件不会被修改。</p>
  ) : null;
}

export function Modal({
  title,
  children,
  onClose,
  wide,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    const trigger = document.activeElement;
    d?.showModal();
    return () => {
      d?.close();
      if (trigger instanceof window.HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={wide ? 'wide' : undefined}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="modal-heading">
        <h2 id={titleId}>{title}</h2>
        <button type="button" aria-label="关闭" className="icon-button" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <div className="modal-body">{children}</div>
    </dialog>
  );
}

export function Field({
  name,
  label,
  hint,
  children,
}: {
  name: string;
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="field" htmlFor={name}>
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

/** A labelled quantity, optionally against a limit, drawn as a thin bar. */
export function Meter({ value, max, tone, progress }: {
  value: number;
  max?: number | null;
  tone?: 'warn' | 'danger';
  /** Completion rather than consumption: full is good news, not an overrun. */
  progress?: boolean;
}) {
  const ratio = max ? Math.min(1, value / max) : 0;
  const level = progress ? (ratio >= 1 ? 'ok' : undefined) : tone ?? (ratio >= 1 ? 'danger' : ratio >= 0.8 ? 'warn' : undefined);
  return (
    <span className={'meter' + (level ? ' ' + level : '') + (max ? '' : ' unbounded')} aria-hidden="true">
      <span style={{ width: (max ? Math.max(ratio * 100, value > 0 ? 3 : 0) : 0) + '%' }} />
    </span>
  );
}
