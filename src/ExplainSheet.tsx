import { CaptureUpdateAction, convertToExcalidrawElements, newElementWith, restoreElements } from '@excalidraw/excalidraw';
import type { ExcalidrawElement, ExcalidrawTextElement } from '@excalidraw/excalidraw/element/types';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { useEffect, useReducer, useRef, useState, type RefObject } from 'react';
import { explain, type Turn } from './api.ts';
import { cropMark, pageUnder } from './crop.ts';
import { bounds, overlap, wrap } from './geometry.ts';
import { Icon } from './Icon.tsx';

type Api = ExcalidrawImperativeAPI;

/** A note: the labelled box next to the page, owned by the mark it explains, or by the note it branches from. */
const isNote = (element: ExcalidrawElement | undefined): element is ExcalidrawElement =>
	!!element && element.type === 'rectangle' && !element.isDeleted && typeof element.customData?.owner === 'string';
const find = (api: Api, id: string | null | undefined) => (id ? api.getSceneElementsIncludingDeleted().find(element => element.id === id) : undefined);
const live = (api: Api, ids: readonly string[]) => ids.flatMap(id => find(api, id) ?? []).filter(element => !element.isDeleted);
const labelOf = (api: Api, note: ExcalidrawElement) => (api.getSceneElements() as readonly ExcalidrawElement[]).find((element): element is ExcalidrawTextElement => element.type === 'text' && element.containerId === note.id);

/** What a note shows: the answer, under its question for a Tanya AI note, so a branch still reads right a week later. */
const noteText = (turn: Turn, tutor: unknown) => (tutor && turn.q ? `${wrap(`? ${turn.q}`)}\n\n` : '') + wrap(turn.a);

/** Loads the note font's glyphs for `text`; measured with a fallback font, the first note of a visit came out narrower than its text. */
const fontFor = (text: string) => document.fonts.load('20px Excalifont', text).catch(() => []);

/** The note's conversation; notes from before follow-ups existed start from their text. */
function turnsOf(api: Api, note: ExcalidrawElement): Turn[] {
	const turns = note.customData?.turns as Turn[] | undefined;
	return turns?.length
		? turns
		: [
				{
					q: null,
					a: (labelOf(api, note)?.originalText ?? '').replace(/\s*\n\s*/g, ' '),
				},
			];
}

/** Which answer the note shows; the latest unless one was picked with "Pakai ini". */
const shownOf = (note: ExcalidrawElement, turns: Turn[]) => {
	const shown = note.customData?.shown;
	return typeof shown === 'number' && turns[shown] ? shown : turns.length - 1;
};

/** The note a branch grew from; none for a note on a mark. */
const parentOf = (api: Api, note: ExcalidrawElement) => {
	const parent = find(api, note.customData?.owner as string | undefined);
	return isNote(parent) ? parent : undefined;
};

/** Every turn from the tree's root down to `note`, so a branch knows what it's a branch of. */
const pathOf = (api: Api, note: ExcalidrawElement): Turn[] => {
	const parent = parentOf(api, note);
	return [...(parent ? pathOf(api, parent) : []), ...turnsOf(api, note)];
};

/** The boxes on the page a note's tree explains; notes from before several boxes have just the owner. */
function marksOf(api: Api, note: ExcalidrawElement) {
	let root = note;
	for (let parent = parentOf(api, root); parent; parent = parentOf(api, root)) root = parent;
	return live(api, (root.customData?.marks as string[] | undefined) ?? [root.customData!.owner as string]);
}

/** Puts answer `shown` in the note, resized to fit, and keeps the conversation on it. Undoable as one step. */
async function updateNote(api: Api, noteId: string, turns: Turn[], shown: number) {
	const text = noteText(turns[shown], find(api, noteId)?.customData?.tutor);
	await fontFor(text);
	const note = find(api, noteId);
	if (!isNote(note)) return;
	const [fitted, made] = convertToExcalidrawElements([
		{
			type: 'rectangle',
			x: note.x,
			y: note.y,
			label: { text, fontSize: 20, textAlign: 'left' },
		},
	]);
	const label = {
		...made,
		containerId: note.id,
		customData: { owner: note.id },
	} as ExcalidrawElement;
	const next = newElementWith(note, {
		width: fitted.width,
		height: fitted.height,
		boundElements: [...(note.boundElements ?? []).filter(bound => bound.type !== 'text'), { type: 'text', id: label.id }],
		customData: { ...note.customData, turns, shown },
	});
	// ponytail: the arrow keeps its end point; a much shorter answer can leave it pointing below the note until the note is moved
	api.updateScene({
		elements: [
			...api
				.getSceneElementsIncludingDeleted()
				.map(element => (element.id === note.id ? next : element.type === 'text' && element.containerId === note.id && !element.isDeleted ? newElementWith(element, { isDeleted: true }) : element)),
			label,
		],
		captureUpdate: CaptureUpdateAction.IMMEDIATELY,
	});
}

/**
 * A note with `text` at `x`, its top at `y` or moved down past anything already there (so branches of one note stack), with an arrow from `from`.
 * Returns the new elements and `from` bound to the arrow; the caller adds them in one update.
 */
function makeNote(api: Api, from: ExcalidrawElement, x: number, y: number, text: string, customData: Record<string, unknown>) {
	const height = text.split('\n').length * 25 + 30;
	for (;;) {
		const hit = api.getSceneElements().filter(element => overlap(element, { x, y, width: 320, height }) > 0);
		if (!hit.length) break;
		y = Math.max(...hit.map(element => element.y + element.height)) + 20;
	}
	const id = crypto.randomUUID();
	const start = { x: from.x + from.width, y: from.y + from.height / 2 };
	// restoreElements moves the arrow's first point to 0,0 as Excalidraw expects; left as converted, dragging the note flings the arrow off-canvas
	const arrowId = crypto.randomUUID();
	const bindable = ['rectangle', 'ellipse', 'diamond'].includes(from.type);
	const added = restoreElements(
		convertToExcalidrawElements([
			{ type: 'rectangle', id, x, y, roundness: { type: 3 }, label: { text, fontSize: 20, textAlign: 'left' }, customData },
			{ type: 'arrow', id: arrowId, ...start, width: x - start.x, height: y + height / 2 - start.y, strokeColor: '#4a8fd6', opacity: 40, end: { id }, customData: { owner: id } },
		], { regenerateIds: false }), // keep our ids: customData.owner and the start binding point at them
		null,
	).map(element =>
		element.type === 'text' ? { ...element, customData: { owner: id } } // the note's label goes with the note
		: element.id === arrowId && bindable ? { ...element, startBinding: { elementId: from.id, focus: 0, gap: 1 } } // arrow follows `from` when it moves
		: element,
	);
	return { id, added, from: bindable ? newElementWith(from, { boundElements: [...(from.boundElements ?? []), { type: 'arrow', id: arrowId }] }) : from };
}

/** Adds `added` and swaps in `changed` as one undo step. */
function commit(api: Api, changed: readonly ExcalidrawElement[], added: readonly ExcalidrawElement[]) {
	const byId = new Map(changed.map(element => [element.id, element]));
	api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted().map(element => byId.get(element.id) ?? element), ...added], captureUpdate: CaptureUpdateAction.IMMEDIATELY });
}

/**
 * A note beside the page, level with the boxes `markIds`, answering `turn`; returns its id. Read fresh, since the answer took a while.
 * Several boxes (a phrase across lines) are grouped so they move and delete together; the first one owns the note and anchors the arrow.
 */
export async function addRootNote(api: Api, markIds: readonly string[], turn: Turn, tutor: boolean) {
	const text = noteText(turn, tutor);
	await fontFor(text);
	const marks = live(api, markIds);
	const target = marks[0] && pageUnder(api, marks[0]);
	if (!target) throw new Error('kotaknya sudah tidak ada di atas halaman');
	const [box] = marks;
	const group = crypto.randomUUID();
	const grouped = marks.length > 1 && !box.groupIds.some(id => marks.every(element => element.groupIds.includes(id))) ? marks.map(element => newElementWith(element, { groupIds: [...element.groupIds, group] })) : [];
	const all = bounds(marks);
	const note = makeNote(api, grouped[0] ?? box, target.x + target.width + 80, all.y + all.height / 2 - (text.split('\n').length * 25 + 30) / 2, text, {
		owner: box.id,
		marks: marks.map(element => element.id),
		turns: [turn],
		...(tutor && { tutor }),
	});
	commit(api, [...grouped, note.from], note.added);
	return note.id;
}

/** A branch: a Tanya AI note right of `parentId`, top-aligned, below its earlier branches; returns its id. Goes when the parent goes. */
async function addChildNote(api: Api, parentId: string, turn: Turn) {
	const text = noteText(turn, true);
	await fontFor(text);
	const parent = find(api, parentId);
	if (!isNote(parent)) throw new Error('catatan induknya sudah dihapus');
	const note = makeNote(api, parent, parent.x + parent.width + 80, parent.y, text, { owner: parent.id, turns: [turn], tutor: true });
	commit(api, [note.from], note.added);
	return note.id;
}

/** The note under a pointer event on `area`, with `reach` screen pixels of slack around it. */
function noteAt(api: Api, area: HTMLElement, event: PointerEvent, reach = 0, skip?: (noteId: string) => boolean) {
	const { scrollX, scrollY, zoom } = api.getAppState();
	const rect = area.getBoundingClientRect();
	const x = (event.clientX - rect.left) / zoom.value - scrollX;
	const y = (event.clientY - rect.top) / zoom.value - scrollY;
	const r = reach / zoom.value;
	return api.getSceneElements().find(note => isNote(note) && !skip?.(note.id) && x >= note.x - r && x <= note.x + note.width + r && y >= note.y - r && y <= note.y + note.height + r);
}

/** Hides the text of every note not in `shown` behind a "?"; pressing one reveals it. The box and its arrow stay visible. */
export function NoteCovers({ api, area, shown, onReveal }: { api: Api; area: RefObject<HTMLDivElement | null>; shown: Set<string>; onReveal: (noteId: string) => void }) {
	const [, redraw] = useReducer((n: number) => n + 1, 0);

	useEffect(() => {
		const element = area.current;
		if (!element) return;
		// The covers let the wheel and drags through to the canvas; only a press on a covered note is caught, before Excalidraw sees it.
		const down = (event: PointerEvent) => {
			const note = noteAt(api, element, event, 0, id => shown.has(id));
			if (!note) return;
			event.stopPropagation();
			event.preventDefault();
			onReveal(note.id);
		};
		element.addEventListener('pointerdown', down, true);
		const offChange = api.onChange(redraw);
		const offScroll = api.onScrollChange(redraw);
		return () => {
			element.removeEventListener('pointerdown', down, true);
			offChange();
			offScroll();
		};
	}, [api, area, shown, onReveal]);

	const { scrollX, scrollY, zoom } = api.getAppState();
	const inset = 4; // scene units, so the note's own border shows around the cover
	// ponytail: one div per note in the whole canvas; skip off-screen ones if a book collects hundreds
	return api
		.getSceneElements()
		.filter(note => isNote(note) && !shown.has(note.id))
		.map(note => (
			<div
				key={note.id}
				style={{
					left: (note.x + inset + scrollX) * zoom.value,
					top: (note.y + inset + scrollY) * zoom.value,
					width: Math.max(0, note.width - 2 * inset) * zoom.value,
					height: Math.max(0, note.height - 2 * inset) * zoom.value,
					borderRadius: 12 * zoom.value,
					fontSize: Math.min(note.height * 0.5, 28) * zoom.value,
				}}
				// The canvas stays light in dark mode, so the cover keeps the canvas grey too.
				className="pointer-events-none absolute z-[2] grid place-items-center bg-canvas font-heading font-semibold text-[#9b9990]"
				aria-hidden
			>
				?
			</div>
		));
}

/**
 * A sparkle on the top-right corner of the note under the pointer, or of the selected one (touch has no hover). Not on a covered note: its conversation holds the answer.
 * With `onCover` (notes hidden), a crossed eye beside it covers the note again.
 */
export function NoteButton({ api, area, onOpen, covered, onCover }: { api: Api; area: RefObject<HTMLDivElement | null>; onOpen: (noteId: string) => void; covered: (noteId: string) => boolean; onCover?: (noteId: string) => void }) {
	const [hovered, setHovered] = useState<string | null>(null);
	const [, redraw] = useReducer((n: number) => n + 1, 0);

	useEffect(() => {
		const element = area.current;
		if (!element) return;
		const move = (event: PointerEvent) => {
			const note = noteAt(api, element, event, 20); // reach: moving onto the button, which overhangs the corner, keeps it
			setHovered(note?.id ?? null);
		};
		const leave = () => setHovered(null);
		element.addEventListener('pointermove', move);
		element.addEventListener('pointerleave', leave);
		// Only this button redraws on every scroll and change, not the whole canvas.
		const offChange = api.onChange(redraw);
		const offScroll = api.onScrollChange(redraw);
		return () => {
			element.removeEventListener('pointermove', move);
			element.removeEventListener('pointerleave', leave);
			offChange();
			offScroll();
		};
	}, [api, area]);

	const { scrollX, scrollY, zoom, selectedElementIds, selectedElementsAreBeingDragged, editingTextElement } = api.getAppState();
	if (selectedElementsAreBeingDragged || editingTextElement) return null;
	const ids = Object.keys(selectedElementIds);
	const selected = ids.length === 1 ? find(api, ids[0]) : undefined;
	const note = [find(api, hovered), selected, selected?.type === 'text' ? find(api, selected.containerId) : undefined].find(isNote);
	if (!note || covered(note.id)) return null;
	const corner = { left: (note.x + note.width + scrollX) * zoom.value, top: (note.y + scrollY) * zoom.value };
	const round = 'absolute z-[3] grid size-7 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-paper shadow-[0_1px_2px_rgb(0_0_0/0.12),0_4px_12px_-4px_rgb(0_0_0/0.2)] ring-1 ring-line-strong transition-colors duration-150';
	return (
		<>
			{onCover && (
				<button onClick={() => onCover(note.id)} style={{ ...corner, left: corner.left - 34 }} className={`${round} text-ink-muted hover:bg-active hover:text-ink`} title="Tutup lagi" aria-label="Tutup lagi catatan ini">
					<Icon name="eyeOff" className="size-4" />
				</button>
			)}
			<button onClick={() => onOpen(note.id)} style={corner} className={`${round} text-accent hover:bg-accent-soft`} title="Tanya lagi" aria-label="Tanya lagi tentang catatan ini">
				<Icon name="sparkles" className="size-4" />
			</button>
		</>
	);
}


const QUICK = {
	explain: ['Lebih detail', 'Terjemahan harfiah', 'Kasih contoh'],
	tutor: ['Lebih detail', 'Kasih contoh', 'Kenapa begitu?'],
	ask: ['Ini maksudnya apa?', 'Jelaskan langkah demi langkah'],
};

/** What the sheet holds: a note's conversation, or a first question about boxes on the page (Tanya AI) that becomes a note once answered. */
export type Sheet = string | { marks: string[] };
const marksFor = (api: Api, sheet: Sheet) => {
	if (typeof sheet !== 'string') return live(api, sheet.marks);
	const note = find(api, sheet);
	return isNote(note) ? marksOf(api, note) : [];
};

/**
 * The conversation behind one note: what DeepSeek saw, every answer, and a box to ask again.
 * Selecting words in an answer offers a branch: a new note about just those words, which the sheet then moves to.
 */
export function ExplainSheet({ api, sheet, onOpen, onClose }: { api: Api; sheet: Sheet; onOpen: (noteId: string) => void; onClose: () => void }) {
	// Read from the note on every render, so undo/redo on the canvas shows up here too.
	const [, redraw] = useReducer((n: number) => n + 1, 0);
	const noteId = typeof sheet === 'string' ? sheet : null;
	const found = find(api, noteId);
	const note = isNote(found) ? found : undefined;
	const tutor = !note || !!note.customData?.tutor;
	const turns = note ? turnsOf(api, note) : [];
	const shown = note ? shownOf(note, turns) : -1;
	const parent = note && parentOf(api, note);
	const parentTurn = parent && turnsOf(api, parent)[shownOf(parent, turnsOf(api, parent))];
	const [image, setImage] = useState<string | null>(null);
	const [draft, setDraft] = useState('');
	const [phrase, setPhrase] = useState<string | null>(null); // the words a branch will be about
	const [picked, setPicked] = useState<{ text: string; top: number; left: number } | null>(null); // words selected in an answer
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const end = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);

	// The same crop the first answer was given, cut again from the marks, so follow-ups and branches see the page too.
	useEffect(() => {
		const marks = marksFor(api, sheet);
		const target = marks[0] && pageUnder(api, marks[0]);
		if (!target) return setError('Kotak tandanya tidak ada di atas halaman, jadi tidak bisa ditanya lagi.');
		let live = true;
		cropMark(api, marks, target).then(
			crop => live && setImage(crop),
			failure => live && setError(`Gagal memuat potongan halaman: ${failure.message}`),
		);
		return () => {
			live = false;
		};
	}, [api, sheet]);

	// The note going away (deleted, or its mark deleted) closes the sheet; any other change may be an undo of its text.
	useEffect(() => api.onChange(() => (noteId === null || isNote(find(api, noteId)) ? redraw() : onClose())), [api, noteId, onClose]);
	// Braces matter: newer Chrome returns a Promise from scrollIntoView, and React would call it as the cleanup.
	useEffect(() => {
		end.current?.scrollIntoView({ block: 'end' });
	}, [turns.length, busy]);

	// Words selected inside one answer get a "Tanya ini" button under them, placed in the scrolling area so it scrolls with the text.
	useEffect(() => {
		const update = () => {
			const selection = getSelection();
			const area = scroller.current;
			const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
			const within = range?.commonAncestorContainer;
			const answer = (within instanceof Element ? within : within?.parentElement)?.closest('[data-answer]');
			const text = selection?.toString().replace(/\s+/g, ' ').trim().slice(0, 200);
			if (!range || !area || !answer || !area.contains(answer) || !text) return setPicked(null);
			const rect = range.getBoundingClientRect();
			const box = area.getBoundingClientRect();
			setPicked({ text, top: rect.bottom - box.top + area.scrollTop + 6, left: Math.min(Math.max(rect.left - box.left, 8), box.width - 110) });
		};
		document.addEventListener('selectionchange', update);
		return () => document.removeEventListener('selectionchange', update);
	}, []);

	function branch(text: string) {
		setPhrase(text);
		setDraft(`Belum paham: "${text}"`);
		getSelection()?.removeAllRanges();
		input.current?.focus();
	}

	async function ask(question: string) {
		question = question.trim();
		if (!question || !image || busy) return;
		setBusy(true);
		setError('');
		try {
			if (!note) {
				const marks = (sheet as { marks: string[] }).marks;
				onOpen(await addRootNote(api, marks, { q: question, a: await explain(image, [], question, true) }, true));
			} else if (phrase) {
				// The question names the words, so the note reads on its own and DeepSeek knows which part of the answer is meant.
				const q = (question.includes(phrase) ? question : `"${phrase}": ${question}`).slice(0, 1000);
				onOpen(await addChildNote(api, note.id, { q, a: await explain(image, pathOf(api, note).slice(-20), q, true) }));
			} else {
				const next = [...turns, { q: question, a: await explain(image, pathOf(api, note).slice(-20), question, tutor) }];
				setDraft('');
				await updateNote(api, note.id, next, next.length - 1);
			}
		} catch (failure) {
			setError(`Gagal: ${(failure as Error).message}`);
		} finally {
			setBusy(false);
		}
	}

	const title = note ? 'Tanya lagi' : 'Tanya AI';
	return (
		<aside className="flex w-[360px] shrink-0 flex-col border-l border-line bg-paper" aria-label={title}>
			<header className="flex h-12 shrink-0 items-center gap-2 border-b border-line pr-2 pl-4">
				<Icon name="sparkles" className="size-4 text-accent" />
				<h2 className="font-heading text-sm font-semibold">{title}</h2>
				<button onClick={onClose} className="ml-auto grid size-7 place-items-center rounded-md text-ink-faint transition-colors duration-150 hover:bg-tint/[0.06] hover:text-ink" aria-label="Tutup">
					<Icon name="x" />
				</button>
			</header>
			<div ref={scroller} className="thin-scroll relative flex-1 space-y-4 overflow-y-auto px-4 py-4">
				{parent && parentTurn && (
					<button onClick={() => onOpen(parent.id)} className="flex w-full items-center gap-1.5 rounded text-left text-xs text-ink-muted transition-colors duration-150 hover:text-ink" title="Kembali ke catatan induk">
						<span aria-hidden>←</span>
						<span className="truncate">{parentTurn.q ?? parentTurn.a}</span>
					</button>
				)}
				{image ? (
					<img src={image} alt="Potongan halaman yang dilihat DeepSeek, bagian yang ditanyakan diberi kotak merah" className="w-full rounded-md ring-1 ring-line" />
				) : (
					!error && <div className="aspect-[4/3] animate-pulse rounded-md bg-shell" />
				)}
				{turns.map((turn, index) => (
					<div key={index} className="space-y-2">
						{turn.q && <p className="ml-10 rounded-lg bg-accent-soft px-3 py-2 text-sm text-ink">{turn.q}</p>}
						<p data-answer className="text-sm leading-relaxed text-ink">
							{turn.a}
						</p>
						{turns.length > 1 &&
							(index === shown ? (
								<p className="text-xs text-accent">Dipakai di catatan</p>
							) : (
								<button onClick={() => updateNote(api, note!.id, turns, index)} className="rounded text-xs text-ink-muted underline decoration-line-strong underline-offset-4 transition-colors duration-150 hover:text-ink hover:decoration-ink">
									Pakai ini
								</button>
							))}
					</div>
				))}
				{picked && (
					<button
						onMouseDown={event => event.preventDefault()} // keep the selection while clicking
						onClick={() => branch(picked.text)}
						style={{ top: picked.top, left: picked.left }}
						className="absolute z-10 flex items-center gap-1 rounded-full bg-paper px-2.5 py-1 text-xs font-medium text-accent shadow-[0_1px_2px_rgb(0_0_0/0.12),0_4px_12px_-4px_rgb(0_0_0/0.2)] ring-1 ring-line-strong transition-colors duration-150 hover:bg-accent-soft"
					>
						<Icon name="sparkles" className="size-3.5" />
						Tanya ini
					</button>
				)}
				{busy && (
					<p className="flex items-center gap-2 text-sm text-ink-faint">
						<Icon name="spin" className="size-3.5 animate-spin" />
						Bertanya ke DeepSeek…
					</p>
				)}
				{error && (
					<p role="alert" className="flex items-start gap-2 text-sm text-danger">
						<Icon name="alert" className="mt-0.5 size-3.5" />
						{error}
					</p>
				)}
				<div ref={end} />
			</div>
			<footer className="shrink-0 space-y-2 border-t border-line p-3">
				{phrase && (
					<p className="flex items-center gap-1.5 text-xs text-ink-muted">
						<span className="truncate">
							Cabang baru tentang <span className="text-ink">“{phrase}”</span>
						</span>
						<button
							onClick={() => {
								setPhrase(null);
								setDraft('');
							}}
							className="grid size-5 shrink-0 place-items-center rounded text-ink-faint transition-colors duration-150 hover:bg-shell hover:text-ink"
							aria-label="Batal membuat cabang"
						>
							<Icon name="x" className="size-3.5" />
						</button>
					</p>
				)}
				<div className="flex flex-wrap gap-1.5">
					{(!note ? QUICK.ask : tutor ? QUICK.tutor : QUICK.explain).map(question => (
						<button
							key={question}
							onClick={() => ask(question)}
							disabled={!image || busy}
							className="rounded-full px-2.5 py-1 text-xs text-ink-muted ring-1 ring-line-strong transition-colors duration-150 hover:bg-shell hover:text-ink disabled:opacity-50"
						>
							{question}
						</button>
					))}
				</div>
				<form
					onSubmit={event => {
						event.preventDefault();
						ask(draft);
					}}
					className="flex items-end gap-2 rounded-lg bg-shell p-1.5 ring-1 ring-line focus-within:ring-accent"
				>
					<textarea
						ref={input}
						value={draft}
						autoFocus={!note}
						onChange={event => setDraft(event.target.value)}
						onKeyDown={event => {
							if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
								event.preventDefault();
								ask(draft);
							}
						}}
						rows={2}
						maxLength={1000}
						placeholder={note ? (phrase ? 'Tanya soal kata itu…' : 'Tanya soal bagian ini…') : 'Tanya soal yang dikotakin…'}
						aria-label="Pertanyaan"
						className="min-h-0 flex-1 resize-none bg-transparent px-1.5 py-1 text-sm outline-none placeholder:text-ink-faint focus-visible:outline-none"
					/>
					<button
						type="submit"
						disabled={!draft.trim() || !image || busy}
						className="grid size-8 shrink-0 place-items-center rounded-md bg-ink text-paper transition-colors duration-150 hover:bg-ink/85 disabled:opacity-40"
						aria-label="Kirim"
					>
						<Icon name="arrowUp" />
					</button>
				</form>
			</footer>
		</aside>
	);
}
