import { useId, useRef, useState } from "react";
import { useCopy } from './language'
import type { FormEvent, ReactNode } from "react";
import { newParticipantName, newRoomLabel } from "../domain/room-names";
import { art, people } from "./demo";
import type { DemoPerson } from "./demo";
import { Person, Sheet } from "./ui";
import { defaultRoomCurrency, isRoomCurrency, roomCurrencies } from "../domain/room-currency";
import type { RoomCurrency } from "../domain/room-currency";

export function Participants({
  roster = people,
  viewer,
  highlightViewer = false,
  actions,
}: {
  roster?: DemoPerson[];
  viewer?: string;
  highlightViewer?: boolean;
  actions?: (person: DemoPerson) => ReactNode;
}) {
  const copy = useCopy();
  const roles: Record<string, string> = {
    'Організатор': 'Organizer',
    'У кімнаті': 'In the room',
    'Вільний профіль': 'Available profile',
    'Вийшов із кімнати': 'Left the room',
    'Вже не в кімнаті': 'No longer in the room',
    'Видалено з кімнати': 'Removed from the room',
  };
  const ordered = highlightViewer ? [...roster].sort((a, b) => Number(b.id === viewer) - Number(a.id === viewer)) : roster;
  return (
    <ul className="surface list roster people-roster">
      {ordered.map((participant) => (
        <li key={participant.id} className={highlightViewer && participant.id === viewer ? "roster-self" : undefined}>
          <Person
            id={participant.id}
            participant={participant}
            viewer={viewer}
          />
          <small className={participant.claimed ? undefined : "unclaimed"}>
            {copy(participant.role, roles[participant.role] ?? participant.role)}
          </small>
          {actions?.(participant)}
        </li>
      ))}
    </ul>
  );
}

type EntryResult = string | void | Promise<string | void>;
type EntryProps = {
  onClose?: () => void;
  blocked?: boolean;
  followUp?: ReactNode;
  intro?: ReactNode;
} & (
  | {
      join: true;
      room: { name: string; roster: DemoPerson[] };
      onJoin: (
        identity: { id: string } | { name: string },
      ) => EntryResult;
    }
  | { join: false; onCreate: (roomName: string, name: string, currency: RoomCurrency) => EntryResult }
);

export function Entry(props: EntryProps) {
  const currencyId = useId();
  const copy = useCopy()
  const [choice, setChoice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const { join, onClose } = props;
  const available = props.join
    ? props.room.roster.filter(({ claimed }) => !claimed)
    : [];
  const validChoice = choice === "new" || available.some(({ id }) => id === choice);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || props.blocked) return;
    const data = new FormData(event.currentTarget);
    if (props.join && !validChoice) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      if (props.join && choice !== "new") {
        setError(await props.onJoin({ id: choice }) ?? "");
        return;
      }
      const name = newParticipantName(String(data.get("name") ?? ""));
      if (!name) {
        setError(copy("Введи ім’я до 80 символів.", "Enter a name of up to 80 characters."));
        return;
      }
      if (props.join) {
        setError(await props.onJoin({ name: name.display }) ?? "");
        return;
      }
      const roomName = String(data.get("room") ?? "");
      const title = onClose ? newRoomLabel(roomName) : newParticipantName(roomName)?.display;
      if (!title) {
        setError(copy("Введи назву кімнати до 80 символів.", "Enter a room name of up to 80 characters."));
        return;
      }
      const currency = data.get("currency");
      if (!isRoomCurrency(currency)) {
        setError(copy("Обери валюту кімнати.", "Choose a room currency."));
        return;
      }
      setError(await props.onCreate(title, name.display, currency) ?? "");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  const title = join ? copy("Приєднатися до кімнати", "Join a room") : copy("Створити кімнату", "Create a room");
  const form = (cancel?: () => void) => (
    <form className={cancel ? "form-stack" : "surface panel form-stack"} onSubmit={submit}>
      {props.intro}
      {join ? (
        <fieldset className="party-group" disabled={busy}>
          <legend>{copy("Як тебе записати?", "How should we list you?")}</legend>
          {available.length === 0 && (
            <p className="muted">
              {copy("Готових імен більше немає. Можеш додати своє.", "No available profiles. You can add your own.")}
            </p>
          )}
          {[
            ...available.map(({ id, name }) => ({
              id,
              label: copy(`Це я — ${name}`, `That’s me — ${name}`),
            })),
            { id: "new", label: copy("Мого імені немає", "My name isn’t listed") },
          ].map(({ id, label }) => (
            <label className="selection-row" key={id}>
              <input
                type="radio"
                name="identity"
                checked={choice === id}
                onChange={() => {
                  setChoice(id);
                  setError("");
                }}
              />{" "}
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
      ) : (
        <>
        <label className="field">
          {copy("Назва кімнати", "Room name")}
          <input
            name="room"
            placeholder={copy("Наприклад, вихідні з друзями", "For example, a weekend with friends")}
            maxLength={80}
            readOnly={busy}
            required
          />
        </label>
        <div className="field">
          <label htmlFor={currencyId}>{copy("Валюта", "Currency")}</label>
          <select id={currencyId} name="currency" defaultValue={defaultRoomCurrency} disabled={busy}>
            {Object.entries(roomCurrencies).map(([code, { name, nameEn, symbol }]) =>
              <option key={code} value={code}>{symbol} {copy(name, nameEn)} · {code}</option>)}
          </select>
        </div>
        </>
      )}
      {(!join || choice === "new") && (
        <label className="field">
          {copy("Твоє ім’я", "Your name")}
          <input
            name="name"
            placeholder={copy("Як тебе звати?", "What’s your name?")}
            maxLength={80}
            readOnly={busy}
            required
          />
        </label>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      <button
        className="button primary"
        type="submit"
        aria-busy={busy || undefined} disabled={busy || props.blocked || (join && !validChoice)}
      >
        {join ? copy("Приєднатися", "Join") : copy("Створити кімнату", "Create a room")}
      </button>
      {props.followUp}
      {cancel && (
        <button className="button quiet" type="button" disabled={busy} onClick={cancel}>
          {copy("Скасувати", "Cancel")}
        </button>
      )}
      {!cancel && <small className="demo-caption">
        {copy("Локальне демо · діє в цій вкладці", "Local demo · this tab only")}
      </small>}
    </form>
  );
  if (onClose) return (
    <Sheet title={title} blurBackdrop closingDisabled={busy} onClose={onClose}>
      {form}
    </Sheet>
  );
  return (
    <main className="workspace entry" id="main" tabIndex={-1}>
      <a className="text-action entry-back" href="#home">{copy("← На головну", "← Back to home")}</a>
      <img src={art.welcome} width="1152" height="648" alt="" />
      <h1 tabIndex={-1}>{title}</h1>
      {props.join && <p>{props.room.name}</p>}
      {form()}
    </main>
  );
}
