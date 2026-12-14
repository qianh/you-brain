import { useEffect, useState } from "react";

import { Button } from "../../components/button.js";
import { Section } from "../../components/card.js";
import { MarkdownView } from "../../components/ui.js";
import { useDaemon } from "../../daemon-context.js";
import { topicPageBody } from "./logic.js";

/** Pages run to about 2,000 characters; folded, the first sections fit without scrolling. */
const FOLDED_LINES = 14;

/** The topic page from `you-brain wiki-topics`: the topic's current state on one page. */
export function TopicPageSection({ topicId, page }: { topicId: string; page: { markdown: string; day: string } }) {
  const { t } = useDaemon();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [topicId]);
  const body = topicPageBody(page.markdown);
  if (body === "") return null;
  const lines = body.split("\n");
  const folded = !open && lines.length > FOLDED_LINES;
  return (
    <Section
      title={t("topicPage")}
      {...(page.day ? { hint: t("topicPageDay", { day: page.day }) } : {})}
      {...(lines.length > FOLDED_LINES
        ? {
            actions: (
              <Button size="sm" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
                {open ? t("topicPageLess") : t("topicPageMore")}
              </Button>
            ),
          }
        : {})}
    >
      <div className={`topics-article${folded ? " is-folded" : ""}`}>
        <MarkdownView source={folded ? lines.slice(0, FOLDED_LINES).join("\n") : body} />
      </div>
    </Section>
  );
}
