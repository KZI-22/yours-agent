import type { RuntimeInfo } from "../types";
import { LogoMark } from "./Logo";

export function EmptyState({
  config,
  onConfigure,
  sideChat,
}: {
  config: RuntimeInfo | null;
  onConfigure: () => void;
  sideChat: boolean;
}) {
  return (
    <div className="empty">
      <div className="empty-mark">
        <LogoMark size={46} />
      </div>
      {!config ? (
        <>
          <h1>先连接一个模型</h1>
          <p className="empty-sub">选择模型服务，或连接本地模型，保存后即可开始对话。</p>
          <button className="btn-primary empty-configure" type="button" onClick={onConfigure}>配置模型</button>
        </>
      ) : (
        <>
          <h1>{sideChat ? "聊点什么？" : "今天想推进什么？"}</h1>
          <p className="empty-sub">
            {sideChat ? "这个话题有自己的对话记录，不会混进主会话。" : "一句话描述目标，Yours 会拆解、追问，然后把事情往前推。"}
          </p>
          <div className="empty-foot">由 {config.modelLabel} 驱动</div>
        </>
      )}
    </div>
  );
}
