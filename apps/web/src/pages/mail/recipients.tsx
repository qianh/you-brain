import { useEffect, useId, useRef, useState } from "react";

import type { MailAddress } from "@you-brain/core/mail/types.js";

import { Icon } from "../../components/icons.js";
import { useDaemon } from "../../daemon-context.js";
import { useImeGuard } from "../../lib/ime-guard.js";
import { mergeAddresses, parseAddresses, recipientLabel, validAddress } from "./compose-logic.js";

const SUGGEST_DELAY_MS = 120;

/** 一行收件人：输入名字或地址会从往来邮件里提示，回车、逗号、分号或移开焦点时变成一个标签。 */
export function Recipients({
  label,
  value,
  onChange,
  autoFocus = false,
  children,
}: {
  label: string;
  value: readonly MailAddress[];
  onChange: (value: MailAddress[]) => void;
  autoFocus?: boolean;
  children?: React.ReactNode;
}) {
  const { client, t } = useDaemon();
  const ime = useImeGuard();
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [found, setFound] = useState<MailAddress[]>([]);
  const [picked, setPicked] = useState(-1);
  const typed = text.trim();

  useEffect(() => {
    setFound([]);
    setPicked(-1);
    if (typed === "") return;
    let stale = false;
    const timer = window.setTimeout(() => {
      client.mailContacts(typed).then(
        (contacts) => {
          if (stale) return;
          const chosen = new Set(value.map((item) => item.address.toLowerCase()));
          setFound(contacts.filter((item) => !chosen.has(item.address.toLowerCase())));
          // 已经是完整地址时不预选，免得回车被换成另一个相近的人。
          setPicked(validAddress(typed) ? -1 : 0);
        },
        () => undefined,
      );
    }, SUGGEST_DELAY_MS);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [client, typed, value]);

  const add = (added: readonly MailAddress[]): void => {
    setText("");
    if (added.length > 0) onChange(mergeAddresses(value, added));
  };

  return (
    <div className="mail-recipients" onClick={(event) => { if (event.target === event.currentTarget) input.current?.focus(); }}>
      <span className="mail-recipients-label">{label}</span>
      <div className="mail-recipients-list">
        {value.map((item) => (
          <span key={item.address} className={validAddress(item.address) ? "mail-recipient" : "mail-recipient is-error"} title={item.address}>
            {recipientLabel(item)}
            <button type="button" aria-label={t("mailRecipientRemove", { name: recipientLabel(item) })} onClick={() => onChange(value.filter((other) => other !== item))}>
              <Icon name="x" size={12} />
            </button>
          </span>
        ))}
        <input
          ref={input}
          autoFocus={autoFocus}
          aria-label={label}
          role="combobox"
          aria-expanded={found.length > 0}
          aria-controls={listId}
          autoComplete="off"
          spellCheck={false}
          value={text}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onChange={(event) => setText(event.target.value)}
          onBlur={() => add(parseAddresses(text))}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData("text/plain");
            if (typed !== "" || !pasted.includes("@")) return;
            event.preventDefault();
            add(parseAddresses(pasted));
          }}
          onKeyDown={(event) => {
            if (ime.isComposing(event)) return;
            if (event.key === "Backspace" && text === "") {
              onChange(value.slice(0, -1));
            } else if (found.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              setPicked((old) => (event.key === "ArrowDown" ? (old + 1) % found.length : (old <= 0 ? found.length : old) - 1));
            } else if (event.key === "Escape" && found.length > 0) {
              event.stopPropagation();
              setFound([]);
            } else if (typed !== "" && ((event.key === "Enter" && !event.metaKey && !event.ctrlKey) || [",", ";", "，", "；", "、"].includes(event.key))) {
              event.preventDefault();
              const choice = event.key === "Enter" ? found[picked] : undefined;
              add(choice ? [choice] : parseAddresses(text));
            }
          }}
        />
        {found.length > 0 ? (
          <ul id={listId} className="mail-suggest" role="listbox">
            {found.map((item, index) => (
              <li key={item.address} role="option" aria-selected={index === picked}>
                <button type="button" tabIndex={-1} onMouseDown={(event) => event.preventDefault()} onClick={() => add([item])}>
                  <span>{recipientLabel(item)}</span>
                  {recipientLabel(item) !== item.address ? <small>{item.address}</small> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {children}
    </div>
  );
}
