import type { DevelopmentTask, TaskProject } from "@you-brain/core/tasks/types.js";
import { Icon } from "../../components/icons.js";
import { useDaemon } from "../../daemon-context.js";
import { taskStatusLabel } from "./logic.js";

// The middle sheet is rendered last. Pick by horizontal lane to avoid the
// lifted sheet stealing hover from its neighbour while the fan is in motion.
export function focusSheet(button: HTMLElement, x: number, count: number) {
  if (count < 2) return;
  const rect = button.getBoundingClientRect();
  const position = (x - rect.left) / rect.width;
  const front = count === 3 && position >= 0.33 && position < 0.67 ? "3" : position < 0.5 ? "1" : "2";
  if (front !== button.dataset.front) button.dataset.front = front;
}

export function ProjectFolder({
  project, sheets, queued, selected, canWrite, onOpen, onAdd,
}: {
  project: TaskProject;
  sheets: DevelopmentTask[];
  queued: number;
  selected: boolean;
  canWrite: boolean;
  onOpen: () => void;
  onAdd: () => void;
}) {
  const { t, language } = useDaemon();
  const add = `${t("tasksNew")} · ${project.name}`;
  return (
    <div className="tasks-folio">
      <button
        type="button"
        className="tasks-project-name"
        aria-pressed={selected}
        title={project.cwd}
        onPointerMove={event => focusSheet(event.currentTarget, event.clientX, sheets.length)}
        onPointerLeave={event => { delete event.currentTarget.dataset.front; }}
        onClick={onOpen}
      >
        <span className="tasks-folder" aria-hidden="true">
          {sheets.map(task => (
            <span className="tasks-paper" key={task.id}>
              <span className="tasks-paper-meta">P{task.priority} · {taskStatusLabel(task, language)}</span>
              <span className="tasks-paper-title">{task.title}</span>
            </span>
          ))}
        </span>
        <span className="tasks-pocket" aria-hidden="true" />
        <span className="tasks-project-title">
          <strong>{project.name}</strong>
          <small>{project.cwd}</small>
        </span>
        <span className="tasks-project-queue" title={t("tasksProjectQueued", { count: queued })}>
          {t("tasksProjectQueued", { count: queued })}
        </span>
      </button>
      <button
        type="button" className="tasks-project-add" disabled={!canWrite}
        aria-label={add} title={add} aria-haspopup="dialog" onClick={onAdd}
      >
        <Icon name="plus" size={18} />
      </button>
    </div>
  );
}
