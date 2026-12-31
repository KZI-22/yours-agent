export function LogoMark({ size = 28 }: { size?: number }) {
  return <span aria-hidden="true" className="logo-mark" style={{ width: size, height: size }} />;
}

export function Wordmark({ compact = false }: { compact?: boolean }) {
  return (
    <span className="wordmark">
      <span className="wordmark-name">Yours</span>
      {!compact && <span className="wordmark-beta">beta</span>}
    </span>
  );
}
