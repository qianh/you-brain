import { useEffect, useRef, useState } from "react";

import { useDaemon } from "../daemon-context.js";
import type { RemoteFileClient, RemoteFileEntry, TransferItem } from "../lib/remote-desktop-files.js";
import { Button, IconButton } from "./button.js";
import { Icon } from "./icons.js";
import "./remote-file-browser.css";

function bytes(value: number): string {
  const unit = Math.min(3, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)));
  return `${(value / 1024 ** unit).toFixed(unit ? 1 : 0)} ${["B", "KB", "MB", "GB"][unit]}`;
}

export function RemoteFileBrowser({ client, transfers }: { client: RemoteFileClient; transfers: TransferItem[] }) {
  const { language } = useDaemon();
  const label = (zh: string, en: string) => language === "zh" ? zh : en;
  const [directory, setDirectory] = useState("");
  const [page, setPage] = useState(0);
  const [more, setMore] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [entries, setEntries] = useState<RemoteFileEntry[] | null>(null);
  const [message, setMessage] = useState("");
  const [collecting, setCollecting] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const finished = transfers.filter((item) => item.direction === "up" && item.status === "done").length;
  const ready = client.ready;

  useEffect(() => {
    if (!ready) return;
    let active = true;
    setMessage("");
    setMore(false);
    void client.listPage(directory, page).then(
      (result) => { if (active) { setEntries(result.entries); setMore(result.more); } },
      (error: Error) => { if (active) { setMessage(error.message); setEntries([]); } },
    );
    return () => { active = false; };
  }, [client, ready, directory, page, refresh, finished]);

  const open = (path: string, next = 0) => {
    setEntries(null);
    setPage(next);
    setDirectory(path);
  };
  const download = async (entry: RemoteFileEntry) => {
    if (!entry.directory) return client.download(entry);
    setCollecting(true);
    try {
      const count = await client.downloadDirectory(entry);
      if (!count) setMessage(label("文件夹为空", "Folder is empty"));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setCollecting(false);
    }
  };
  const upload = (files: FileList | null) => {
    if (files?.length) client.upload(Array.from(files), directory);
  };

  return (
    <section className="rd-files" onDragOver={(event) => event.preventDefault()} onDrop={(event) => {
      event.preventDefault();
      event.stopPropagation();
      upload(event.dataTransfer.files);
    }}>
      <header>
        <IconButton label={label("上一级", "Parent folder")} disabled={!directory} onClick={() => open(directory.split("/").slice(0, -1).join("/"))}>
          <Icon name="arrow-up" size={16} />
        </IconButton>
        <strong title={directory}>~/Downloads/U-Brain/{directory}</strong>
        {(more || page > 0) && <>
          <Button size="sm" disabled={page === 0 || !entries} onClick={() => open(directory, page - 1)}>{label("上一页", "Previous")}</Button>
          <small>{page + 1}</small>
          <Button size="sm" disabled={!more || !entries} onClick={() => open(directory, page + 1)}>{label("下一页", "Next")}</Button>
        </>}
        <IconButton label={label("刷新", "Refresh")} onClick={() => setRefresh((value) => value + 1)}><Icon name="refresh" size={16} /></IconButton>
        <input ref={picker} hidden multiple type="file" onChange={(event) => { upload(event.target.files); event.target.value = ""; }} />
        <input ref={folder} hidden multiple type="file" onChange={(event) => { upload(event.target.files); event.target.value = ""; }} />
        <Button size="sm" variant="primary" disabled={!ready} onClick={() => picker.current?.click()}>{label("上传文件", "Upload files")}</Button>
        <Button size="sm" disabled={!ready} onClick={() => {
          folder.current?.setAttribute("webkitdirectory", "");
          folder.current?.click();
        }}>{label("上传文件夹", "Upload folder")}</Button>
      </header>
      {message && <p role="alert">{message}</p>}
      <div className="rd-files-list" key={`${directory}:${page}`}>
        {!entries || collecting ? <p role="status">{label("读取目录中…", "Loading folder…")}</p>
          : !entries.length && !message ? <p>{label("文件夹为空", "Folder is empty")}</p> : null}
        {entries?.map((entry) => (
          <div key={entry.path}>
            <button type="button" title={entry.name} disabled={collecting} onClick={() => entry.directory ? open(entry.path) : void download(entry)}>
              <Icon name={entry.directory ? "folder" : "file"} size={16} /><span>{entry.name}</span>
            </button>
            <small>{entry.directory ? label("文件夹", "Folder") : bytes(entry.size)}</small>
            <IconButton label={label("下载", "Download")} disabled={collecting} onClick={() => void download(entry)}><Icon name="download" size={16} /></IconButton>
          </div>
        ))}
      </div>
      {transfers.length > 0 && (
        <aside>
          <header>
            <strong>{label("传输任务", "Transfers")} · {transfers.length}</strong>
            <Button size="sm" variant="ghost" onClick={() => client.clearFinished()}>{label("清除已结束", "Clear finished")}</Button>
          </header>
          {transfers.map((item) => (
            <div key={item.id}>
              <Icon name={item.direction === "up" ? "arrow-up" : "arrow-down"} size={14} />
              <span title={item.savedAt ?? item.name}>{item.name}</span>
              {item.status === "active" && <progress max={item.size || 1} value={item.transferred} />}
              <small title={item.error}>{item.status === "error" ? item.error : item.status === "active" ? `${bytes(item.transferred)} / ${bytes(item.size)}`
                : { done: label("已完成", "Done"), cancelled: label("已取消", "Cancelled"), queued: label("排队中", "Queued"), paused: label("已暂停", "Paused") }[item.status]}</small>
              {(item.status === "queued" || item.status === "active") && <Button size="sm" variant="ghost" onClick={() => client.pause(item.id)}>{label("暂停", "Pause")}</Button>}
              {(item.status === "paused" || item.status === "error") && <Button size="sm" variant="ghost" onClick={() => client.resume(item.id)}>{item.status === "paused" ? label("继续", "Resume") : label("重试", "Retry")}</Button>}
              {["active", "queued", "paused"].includes(item.status) && <IconButton label={label("取消", "Cancel")} onClick={() => client.cancel(item.id)}><Icon name="x" size={14} /></IconButton>}
            </div>
          ))}
        </aside>
      )}
    </section>
  );
}
