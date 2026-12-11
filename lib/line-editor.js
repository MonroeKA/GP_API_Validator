// Single-line editor for the interactive shell. It reads raw keypresses instead
// of using readline's prompt so it can draw a live command palette and grey
// inline suggestions under the cursor. Each keystroke clears and redraws one
// frame (prompt, line, palette) using relative cursor moves, so it keeps working
// when the terminal scrolls.

import { emitKeypressEvents } from 'readline';

const MAX_ITEMS = 8;
const ESC = '\x1b[';
const stripAnsi = text => String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const width = text => [...stripAnsi(text)].length;
const truncate = (text, max) => {
    if (max <= 0) return '';
    if (width(text) <= max) return text;
    // Cut on visible characters while keeping escape sequences intact.
    let out = '';
    let seen = 0;
    for (const part of String(text).split(/(\x1b\[[0-9;?]*[A-Za-z])/)) {
        if (part.startsWith('\x1b[')) {
            out += part;
            continue;
        }
        for (const ch of part) {
            if (seen >= max - 1) return `${out}…${ESC}0m`;
            out += ch;
            seen += 1;
        }
    }
    return out;
};

// Where text ends when written from column 0 of a terminal `columns` wide.
export function layout(text, columns) {
    let row = 0;
    let col = 0;
    for (const _ of stripAnsi(text)) {
        if (col + 1 > columns) {
            row += 1;
            col = 0;
        }
        col += 1;
    }
    return { row, col };
}

// Key description for a single raw character, matching readline's naming.
function plainKey(ch) {
    const code = ch.charCodeAt(0);
    if (ch === '\r' || ch === '\n') return { name: 'return', sequence: ch };
    if (ch === '\t') return { name: 'tab', sequence: ch };
    if (ch === '\x7f' || ch === '\b') return { name: 'backspace', sequence: ch };
    if (ch === '\x1b') return { name: 'escape', sequence: ch };
    if (code >= 1 && code <= 26) return { name: String.fromCharCode(code + 96), ctrl: true, sequence: ch };
    return { name: /^[a-z]$/i.test(ch) ? ch.toLowerCase() : undefined, sequence: ch };
}

export class LineEditor {
    constructor({ input, output, prompt, suggest, history = () => [], style, synchronous = false }) {
        Object.assign(this, { input, output, promptFn: prompt, suggestFn: suggest, historyFn: history, style, synchronous });
        this.line = '';
        this.cursor = 0;
        this.renderedCursorRow = 0;
        this.onKeypress = (str, key) => this.handleKey(str, key || {});
        this.onResize = () => this.scheduleRender();
    }

    read() {
        this.line = '';
        this.cursor = 0;
        this.palette = null;
        this.selected = 0;
        this.scroll = 0;
        this.dismissed = false;
        this.forced = false;
        this.historyIndex = undefined;
        this.notice = this.pendingNotice;
        this.pendingNotice = undefined;
        this.renderedCursorRow = 0;
        this.attach();
        return new Promise(resolve => {
            this.resolve = resolve;
            this.render();
        });
    }

    attach() {
        emitKeypressEvents(this.input);
        if (this.input.isTTY) this.input.setRawMode(true);
        this.input.on('keypress', this.onKeypress);
        this.output.on?.('resize', this.onResize);
        this.input.resume();
    }

    detach() {
        this.input.off('keypress', this.onKeypress);
        this.output.off?.('resize', this.onResize);
        if (this.input.isTTY) this.input.setRawMode(false);
        this.input.pause();
    }

    finish(result) {
        const resolve = this.resolve;
        this.resolve = undefined;
        this.detach();
        resolve?.(result);
    }

    setLine(line, cursor = line.length) {
        this.line = line;
        this.cursor = cursor;
        this.historyIndex = undefined;
        this.dismissed = false;
        this.notice = undefined;
        this.refreshPalette();
    }

    refreshPalette() {
        const live = this.line.startsWith('/');
        if (this.dismissed || (!live && !this.forced)) {
            this.palette = null;
            return;
        }
        // Suggestions describe the text before the cursor.
        this.palette = this.suggestFn(this.line.slice(0, this.cursor));
        this.selected = 0;
        this.scroll = 0;
    }

    paletteVisible() {
        return Boolean(this.palette && (this.palette.items.length > 0 || this.palette.title));
    }

    selectedItem() {
        return this.palette?.items[this.selected];
    }

    typedToken() {
        return this.palette ? this.line.slice(this.palette.start, this.palette.end) : '';
    }

    accept(item) {
        const head = this.line.slice(0, this.palette.start) + item.value + (item.suffix ?? '');
        const tail = this.line.slice(this.palette.end);
        this.forced = false;
        this.setLine(head + (item.suffix ? tail.replace(/^ +/, '') : tail), head.length);
    }

    // Grey text after the cursor: the rest of the selected suggestion, or a history match.
    ghost() {
        if (!this.style.color || this.cursor !== this.line.length || this.line === '') return '';
        const item = this.selectedItem();
        if (item) {
            const typed = this.typedToken();
            return typed && item.value.toLowerCase().startsWith(typed.toLowerCase()) ? item.value.slice(typed.length) : '';
        }
        if (this.paletteVisible()) return '';
        const match = [...this.historyFn()].reverse().find(entry => entry.startsWith(this.line) && entry !== this.line);
        return match ? match.slice(this.line.length) : '';
    }

    historyStep(direction) {
        const entries = this.historyFn();
        if (entries.length === 0) return;
        if (this.historyIndex === undefined) {
            if (direction === 1) return;
            this.historyDraft = this.line;
        }
        // With text typed, only entries starting with it are visited.
        let index = (this.historyIndex ?? entries.length) + direction;
        while (index >= 0 && index < entries.length && !entries[index].startsWith(this.historyDraft)) index += direction;
        if (index < 0) return;
        if (index >= entries.length) {
            this.line = this.historyDraft;
            this.historyIndex = undefined;
        } else {
            this.line = entries[index];
            this.historyIndex = index;
        }
        this.cursor = this.line.length;
        this.palette = null;
        this.notice = undefined;
    }

    moveSelection(delta) {
        const count = this.palette?.items.length ?? 0;
        if (!count) return;
        this.selected = Math.abs(delta) === 1
            ? (this.selected + delta + count) % count
            : Math.max(0, Math.min(count - 1, this.selected + delta));
        if (this.selected < this.scroll) this.scroll = this.selected;
        if (this.selected >= this.scroll + MAX_ITEMS) this.scroll = this.selected - MAX_ITEMS + 1;
    }

    tab() {
        if (!this.palette?.items.length) {
            this.forced = true;
            this.dismissed = false;
            this.refreshPalette();
            if (this.palette?.items.length === 1) this.accept(this.palette.items[0]);
            return;
        }
        this.accept(this.selectedItem());
    }

    submit() {
        const item = this.selectedItem();
        const typed = this.typedToken();
        // "/doc" + Enter runs /doctor, but only when the pick starts with what was typed.
        if (item?.kind === 'command' && this.palette.start === 0 && typed.length > 1
            && item.value.toLowerCase() !== typed.toLowerCase() && item.value.toLowerCase().startsWith(typed.toLowerCase())) {
            this.accept(item);
        }
        this.line = this.line.trimEnd();
        this.cursor = this.line.length;
        this.palette = null;
        this.notice = undefined;
        this.renderFrame(false);
        this.output.write('\r\n');
        this.renderedCursorRow = 0;
        this.finish({ type: 'line', line: this.line });
    }

    interrupt() {
        if (this.line) {
            this.setLine('');
            this.lastInterrupt = 0;
            return;
        }
        if (Date.now() - (this.lastInterrupt || 0) < 2000) {
            this.renderFrame(false);
            this.output.write('\r\n');
            this.finish({ type: 'exit' });
            return;
        }
        this.lastInterrupt = Date.now();
        this.notice = 'Press Ctrl+C again to exit';
    }

    handleKey(str, key) {
        if (!this.resolve) return;
        // Some terminals deliver Esc glued to the next key; Node then reports a single
        // "meta" key. Treat it as Esc followed by that key.
        const seq = key.sequence;
        if (key.meta && typeof seq === 'string' && seq.length === 2 && seq[0] === '\x1b' && seq[1] !== '[' && seq[1] !== 'O') {
            this.handleKey(undefined, { name: 'escape', sequence: '\x1b' });
            return this.handleKey(seq[1], plainKey(seq[1]));
        }
        if (key.ctrl) {
            switch (key.name) {
                case 'c': this.interrupt(); break;
                case 'd':
                    if (!this.line) {
                        this.renderFrame(false);
                        this.output.write('\r\n');
                        return this.finish({ type: 'exit' });
                    }
                    this.setLine(this.line.slice(0, this.cursor) + this.line.slice(this.cursor + 1), this.cursor);
                    break;
                case 'a': this.moveCursor(0); break;
                case 'e': this.moveCursor(this.line.length); break;
                case 'u': this.setLine(this.line.slice(this.cursor), 0); break;
                case 'k': this.setLine(this.line.slice(0, this.cursor), this.cursor); break;
                case 'w': {
                    const before = this.line.slice(0, this.cursor).replace(/\S+\s*$/, '');
                    this.setLine(before + this.line.slice(this.cursor), before.length);
                    break;
                }
                case 'l': this.output.write(`${ESC}2J${ESC}H`); this.renderedCursorRow = 0; break;
                case 'p': this.up(); break;
                case 'n': this.down(); break;
                case 'left': this.moveCursor(this.line.slice(0, this.cursor).replace(/\S+\s*$/, '').length); break;
                case 'right': {
                    const match = this.line.slice(this.cursor).match(/^\s*\S+/);
                    this.moveCursor(this.cursor + (match ? match[0].length : 0));
                    break;
                }
                default: return;
            }
            return this.scheduleRender();
        }
        switch (key.name) {
            case 'return':
            case 'enter':
                return this.submit();
            case 'tab': this.tab(); break;
            case 'escape':
                if (this.paletteVisible()) {
                    this.dismissed = true;
                    this.forced = false;
                    this.palette = null;
                }
                break;
            case 'backspace':
                if (this.cursor > 0) this.setLine(this.line.slice(0, this.cursor - 1) + this.line.slice(this.cursor), this.cursor - 1);
                break;
            case 'delete':
                if (this.cursor < this.line.length) this.setLine(this.line.slice(0, this.cursor) + this.line.slice(this.cursor + 1), this.cursor);
                break;
            case 'left': this.moveCursor(this.cursor - 1); break;
            case 'right': this.acceptGhostOr(() => this.moveCursor(this.cursor + 1)); break;
            case 'end': this.acceptGhostOr(() => this.moveCursor(this.line.length)); break;
            case 'home': this.moveCursor(0); break;
            case 'up': this.up(); break;
            case 'down': this.down(); break;
            case 'pageup': this.moveSelection(-MAX_ITEMS); break;
            case 'pagedown': this.moveSelection(MAX_ITEMS); break;
            default: {
                // Printable input, including pasted text (newlines and control characters dropped).
                const text = (str || '').replace(/[\x00-\x1f\x7f]/g, '');
                if (!text || key.meta) return;
                this.setLine(this.line.slice(0, this.cursor) + text + this.line.slice(this.cursor), this.cursor + text.length);
            }
        }
        this.scheduleRender();
    }

    moveCursor(to) {
        const next = Math.max(0, Math.min(this.line.length, to));
        if (next === this.cursor) return;
        this.cursor = next;
        if (this.palette) this.refreshPalette();
    }

    acceptGhostOr(fallback) {
        const ghost = this.ghost();
        if (!ghost) return fallback();
        const item = this.selectedItem();
        if (item) this.accept(item);
        else this.setLine(this.line + ghost);
    }

    up() {
        if (this.palette?.items.length) this.moveSelection(-1);
        else this.historyStep(-1);
    }

    down() {
        if (this.palette?.items.length) this.moveSelection(1);
        else this.historyStep(1);
    }

    scheduleRender() {
        if (this.synchronous) return this.render();
        if (this.renderScheduled) return;
        this.renderScheduled = true;
        setImmediate(() => {
            this.renderScheduled = false;
            if (this.resolve) this.render();
        });
    }

    render() {
        this.renderFrame(true);
    }

    paletteLines(columns) {
        if (!this.paletteVisible()) return [];
        const { style } = this;
        const set = this.palette;
        const max = columns - 1;
        const lines = [];
        if (set.title) lines.push(truncate(style.dim(`  ${set.title}`), max));
        if (!set.items.length) return lines;
        const shown = set.items.slice(this.scroll, this.scroll + MAX_ITEMS);
        const longest = Math.max(8, ...shown.map(item => width(item.label || item.value)));
        // Narrow terminals: give labels the full width and drop descriptions.
        const narrow = columns < 70;
        const labelWidth = narrow ? Math.min(longest, columns - 4) : Math.min(Math.max(24, Math.floor(columns / 2)), longest);
        shown.forEach((item, offset) => {
            const isSelected = this.scroll + offset === this.selected;
            const label = truncate(item.label || item.value, labelWidth);
            const padded = label + ' '.repeat(Math.max(0, labelWidth - width(label)));
            const pointer = isSelected ? style.accent('❯') : ' ';
            const text = isSelected ? style.selected(padded) : padded;
            const description = item.description && !narrow ? `  ${style.dim(item.description)}` : '';
            lines.push(truncate(`${pointer} ${text}${description}`, max));
        });
        const count = set.items.length > MAX_ITEMS ? `  ${this.selected + 1}/${set.items.length}` : '';
        lines.push(truncate(style.dim(`  ↑↓ select · tab complete · ↵ run · esc close${count}`), max));
        return lines;
    }

    renderFrame(withExtras) {
        const columns = Math.max(10, this.output.columns || 80);
        const prompt = this.promptFn();
        const plainPrompt = stripAnsi(prompt);
        const lineEnd = layout(plainPrompt + this.line, columns);
        let ghost = withExtras ? this.ghost() : '';
        const room = (lineEnd.col >= columns ? columns : columns - lineEnd.col) - 1;
        if (width(ghost) > room) ghost = room > 1 ? truncate(ghost, room) : '';

        const end = layout(plainPrompt + this.line + ghost, columns);
        const cursorAt = layout(plainPrompt + this.line.slice(0, this.cursor), columns);
        const cursorRow = cursorAt.col >= columns ? cursorAt.row + 1 : cursorAt.row;
        const cursorCol = cursorAt.col >= columns ? 0 : cursorAt.col;

        let frame = `${ESC}?25l\r`;
        if (this.renderedCursorRow > 0) frame += `${ESC}${this.renderedCursorRow}A`;
        frame += `${ESC}J${prompt}${this.line}${ghost ? this.style.dim(ghost) : ''}`;
        // Text ending exactly on the last column leaves a pending wrap; step down explicitly.
        const wrapsAtEnd = end.col >= columns;
        if (wrapsAtEnd) frame += '\r\n';
        const extras = withExtras ? [...this.paletteLines(columns), ...(this.notice ? [truncate(this.style.dim(this.notice), columns - 1)] : [])] : [];
        for (const extra of extras) frame += `\r\n${extra}`;
        const finalRow = (wrapsAtEnd ? end.row + 1 : end.row) + extras.length;
        const up = finalRow - cursorRow;
        if (up > 0) frame += `${ESC}${up}A`;
        frame += `${ESC}${cursorCol + 1}G${ESC}?25h`;
        this.renderedCursorRow = cursorRow;
        this.output.write(frame);
    }
}
