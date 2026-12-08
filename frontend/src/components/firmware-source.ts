import { LitElement, html, css, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { HomeAssistant } from '../types';
import { getFirmwareSource, setFirmwareSource, type FirmwareSource } from '../api';
import { stopHaKeys } from '../utils/stop-ha-keys';

const ERRORS: Record<string, string> = {
  not_found: "Couldn't find that repo on GitHub (it may be private).",
  rate_limited: 'GitHub is limiting requests right now; it will try again within the hour.',
  unreachable: "Couldn't reach GitHub from Home Assistant.",
  no_releases: 'That repo has no releases for this kind of radio yet.',
};

/**
 * "Firmware source" for one radio: official MeshCore by default, or a GitHub
 * repo the user names for a custom build. Shows that repo's newest release
 * beside the version the radio reports.
 */
@customElement('meshcore-firmware-source')
export class FirmwareSourceEl extends LitElement {
  @property({ attribute: false }) hass?: HomeAssistant;
  @property() prefix = '';
  @property() role: 'companion' | 'repeater' | 'room' = 'repeater';
  @property() installed?: string;
  @state() private _src: FirmwareSource | null = null;
  @state() private _editing = false;
  @state() private _repo = '';
  @state() private _pre = false;
  @state() private _err = '';
  @state() private _busy = false;
  private _loadedFor = '';

  protected willUpdate() {
    const key = `${this.prefix}|${this.role}|${this.installed ?? ''}`;
    if (this.hass && this.prefix && key !== this._loadedFor) {
      this._loadedFor = key;
      void this._load();
    }
  }

  private async _load(refresh = false) {
    if (!this.hass) return;
    this._src = await getFirmwareSource(this.hass, this.prefix, this.role, this.installed, refresh);
    this.dispatchEvent(new CustomEvent('firmware-source', { detail: { custom: !!this._src?.repo } }));
  }

  private _edit() {
    this._repo = this._src?.repo ?? '';
    this._pre = !!this._src?.include_pre;
    this._err = '';
    this._editing = true;
  }

  private async _save(repo: string | null) {
    if (!this.hass) return;
    this._busy = true;
    this._err = '';
    try {
      await setFirmwareSource(this.hass, this.prefix, repo, this._pre);
      this._editing = false;
      await this._load(true);
    } catch (e) {
      this._err = (e as { message?: string })?.message ?? 'Could not save';
    } finally {
      this._busy = false;
    }
  }

  render() {
    const s = this._src;
    if (!s) return nothing;
    if (this._editing) return this._renderEditor();
    if (!s.repo) {
      return s.admin ? html`<button class="link" @click=${this._edit}
        title="Running a forked or custom build? Name the GitHub repo it comes from to compare against its releases instead">Custom firmware?</button>` : nothing;
    }
    const l = s.latest;
    const date = l?.published ? new Date(l.published).toLocaleDateString() : '';
    return html`<div class="src">
      <span>Source: <a href="https://github.com/${s.repo}/releases" target="_blank" rel="noopener">${s.repo}</a></span>
      ${l ? html`<span>Latest: <a href=${l.url ?? `https://github.com/${s.repo}/releases`} target="_blank" rel="noopener">${l.tag}</a>${l.prerelease ? ' (pre-release)' : ''}${date ? ` · ${date}` : ''}
        ${s.matches === true ? html`<span class="badge ok">installed</span>`
          : s.matches === false ? html`<span class="badge info" title="The radio reports ${this.installed ?? 'a different version'}. Release names vary between forks, so check the notes if unsure.">differs</span>` : nothing}</span>` : nothing}
      ${s.error ? html`<span class="err">${ERRORS[s.error] ?? `GitHub error (${s.error}).`}</span>` : nothing}
      ${s.admin ? html`<button class="link" @click=${this._edit}>Change</button>` : nothing}
    </div>`;
  }

  private _renderEditor() {
    return html`<div class="edit" @keydown=${stopHaKeys}>
      <label>GitHub repo of this radio's firmware
        <input type="text" placeholder="owner/name or a github.com link" .value=${this._repo}
          @input=${(e: Event) => { this._repo = (e.target as HTMLInputElement).value; }}
          @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter') void this._save(this._repo.trim() || null); }} /></label>
      <label class="chk"><input type="checkbox" .checked=${this._pre} @change=${(e: Event) => { this._pre = (e.target as HTMLInputElement).checked; }} />Include pre-releases</label>
      <p class="note">Its releases are checked every 12 hours. If the repo labels releases by role (companion-…, repeater-…), only this radio's kind counts.</p>
      ${this._err ? html`<p class="err">${this._err}</p>` : nothing}
      <div class="btns">
        <button class="b primary" ?disabled=${this._busy || !this._repo.trim()} @click=${() => this._save(this._repo.trim())}>Save</button>
        ${this._src?.repo ? html`<button class="b" ?disabled=${this._busy} @click=${() => this._save(null)}>Use official MeshCore</button>` : nothing}
        <button class="b" @click=${() => { this._editing = false; }}>Cancel</button>
      </div>
    </div>`;
  }

  static styles = css`
    :host { display: block; font-size: 12px; color: var(--secondary-text-color); }
    .src { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; margin-top: 2px; }
    a { color: var(--primary-color); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .link { background: none; border: none; padding: 0; color: var(--primary-color); font: inherit; cursor: pointer; }
    .badge { margin-left: 4px; padding: 0 6px; border-radius: 8px; font-size: 11px; }
    .badge.ok { background: rgba(76, 175, 80, 0.18); color: var(--success-color, #4caf50); }
    .badge.info { background: rgba(3, 169, 244, 0.15); color: var(--primary-color, #03a9f4); }
    .err { color: var(--error-color, #f44336); }
    .edit { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; padding: 8px; border: 1px solid var(--divider-color); border-radius: 8px; }
    .edit label { display: flex; flex-direction: column; gap: 3px; color: var(--primary-text-color); }
    .edit label.chk { flex-direction: row; align-items: center; gap: 6px; }
    input[type='text'] { padding: 6px 8px; border-radius: 6px; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-text-color); font: inherit; }
    .note { margin: 0; }
    .btns { display: flex; gap: 6px; flex-wrap: wrap; }
    .b { padding: 4px 10px; border-radius: 6px; border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); font: inherit; cursor: pointer; }
    .b.primary { background: var(--primary-color); border-color: var(--primary-color); color: var(--text-primary-color, #fff); }
    .b[disabled] { opacity: 0.5; cursor: default; }
  `;
}
