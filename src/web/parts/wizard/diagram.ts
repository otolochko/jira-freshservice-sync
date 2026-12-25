import type { App } from '../../app.js';
import { buildMappingDiagram, drawMappingDiagram, mappingDiagramNeighbour, type DiagramEvent, type DiagramInput, type DiagramKind, type DiagramNode, type DiagramRow, type MappingDiagram } from '../../mappingDiagram.js';
import { defaultFreshFields, defaultFreshStatuses, defaultJiraFields } from './catalogues.js';

/** The two views of the matrix and field mapping stages. */
export type MappingView = 'table' | 'diagram';

/** What the getter gives while the diagram is not shown, so nothing is computed then. */
const EMPTY_DIAGRAM: MappingDiagram = { width: 0, height: 0, nodes: [], edges: [], details: { title: '', sections: [], merge: '' }, status: '', incomplete: '' };

/** The word for a row of each stage. */
const ROW_NOUNS: Record<DiagramKind, string> = { statuses: 'status', priorities: 'priority', fields: 'field' };

/** The priorities a Freshworks ticket has, as the table's select lists them. */
const FRESH_PRIORITIES = [{ key: '1', label: 'Low' }, { key: '2', label: 'Medium' }, { key: '3', label: 'High' }, { key: '4', label: 'Urgent' }];

const DOM_ID_PREFIX = 'mapping-node-';

/** The diagram node id of a button of the diagram, or null for any other element. */
function nodeIdOf(target: EventTarget | null): string | null {
  const domId = (target as { id?: string } | null)?.id ?? '';
  return domId.startsWith(DOM_ID_PREFIX) ? decodeURIComponent(domId.slice(DOM_ID_PREFIX.length)) : null;
}

/** The mapping diagram of the matrix and field stages (JFSHD-183): a view of `buildMappingDiagram` for the edited form. */
export function wizardDiagramPart() {
  // The diagram of the last inputs: many bindings of one render read it, and a rule can have a hundred field rows.
  let cache: { key: string; diagram: MappingDiagram } | null = null;

  return {
    wizardMappingView: 'table' as MappingView,
    wizardDiagramEvent: 'update' as DiagramEvent,
    wizardDiagramSelectedId: '',
    /** The node that last had the focus; the diagram is one tab stop. */
    wizardDiagramFocusId: '',

    /** The shown stage when it has a diagram; '' otherwise. */
    get wizardMappingStage(): DiagramKind | '' {
      const tab = this.wizardTab;
      return tab === 'statuses' || tab === 'priorities' || tab === 'fields' ? tab : '';
    },

    get wizardDiagramTitle(): string {
      const stage = this.wizardMappingStage;
      return stage ? `${ROW_NOUNS[stage].replace(/^./, c => c.toUpperCase())} mapping diagram` : '';
    },

    /** The diagram of the unsaved draft; empty while it is not shown. */
    get wizardDiagram(): MappingDiagram {
      const kind = this.wizardMappingStage;
      if (!this.wizardOpen || !kind || this.wizardMappingView !== 'diagram') return EMPTY_DIAGRAM;
      let jira: DiagramInput['jira'];
      let fresh: DiagramInput['fresh'];
      if (kind === 'statuses') {
        jira = this.wizardJiraIssueTypeStatuses.map(name => ({ key: name, label: name }));
        fresh = (this.freshStatuses.length ? this.freshStatuses : defaultFreshStatuses).map(s => ({ key: String(s.id), label: s.name }));
      } else if (kind === 'priorities') {
        jira = this.jiraPriorities.map(p => ({ key: p.name, label: p.name }));
        fresh = FRESH_PRIORITIES;
      } else {
        jira = (this.jiraFields.length ? this.jiraFields : defaultJiraFields).map(f => ({ key: f.id, label: f.name }));
        fresh = (this.freshFields.length ? this.freshFields : defaultFreshFields).map(f => ({ key: f.id, label: f.name }));
      }
      const { direction, statusMappings, priorityMappings, fieldMappings } = this.wizardForm;
      const input: DiagramInput = {
        kind, event: this.wizardDiagramEvent, selectedId: this.wizardDiagramSelectedId, focusId: this.wizardDiagramFocusId,
        rule: { direction, statusMappings, priorityMappings, fieldMappings }, freshName: this.wizardFreshName, jira, fresh,
        freshDefaults: kind === 'statuses' && !this.freshStatuses.length
      };
      // Reads every value of the rows, so an edit of any of them draws the diagram again.
      const key = JSON.stringify(input);
      if (cache?.key !== key) cache = { key, diagram: buildMappingDiagram(JSON.parse(key) as DiagramInput) };
      return cache.diagram;
    },

    /** What the shown diagram leaves out or cannot know, as lines under its details. */
    get wizardDiagramNotes(): string[] {
      const kind = this.wizardMappingStage;
      if (!this.wizardOpen || !kind || this.wizardMappingView !== 'diagram') return [];
      const { incomplete } = this.wizardDiagram;
      const notes = incomplete ? [incomplete] : [];
      if (kind === 'statuses') {
        if (!this.wizardJiraIssueTypeStatuses.length) notes.push('The statuses of the Jira issue type are not loaded, so only those of the rows and built-in rules are shown.');
        if (!this.freshStatuses.length) notes.push(`The ${this.wizardFreshName} statuses are not loaded, so the default ones and those of the rows are shown.`);
        notes.push('The diagram shows the mapping only. Whether Jira offers a transition depends on the current status of the issue and its workflow.');
      }
      if (kind === 'priorities' && !this.jiraPriorities.length) notes.push('The Jira priorities are not loaded, so only those of the rows and built-in rules are shown.');
      return notes;
    },

    /**
     * Selects a node; selecting the selected one again clears it. A pointer selection brings the details into view, which are
     * under the diagram on a narrow screen; a keyboard one (a click event whose detail is 0) leaves the page where the focus is.
     */
    selectDiagramNode(id: string, event?: { detail?: number }): void {
      this.wizardDiagramSelectedId = this.wizardDiagramSelectedId === id ? '' : id;
      if (!this.wizardDiagramSelectedId || !event?.detail) return;
      void this.$nextTick(() => this.$refs.mappingDiagramDetails?.scrollIntoView({ block: 'nearest' }));
    },

    /** The DOM id of a node's button; a DOM id holds no whitespace, so the node id is percent-encoded. */
    diagramDomId(id: string): string {
      return DOM_ID_PREFIX + encodeURIComponent(id);
    },

    /**
     * An arrow key on a node moves the focus to its neighbour; with Alt, Ctrl, Meta or Shift held, or with no
     * neighbour, the key is left alone. Escape is not handled: it closes the editor, as everywhere in it.
     */
    onDiagramKey(event: KeyboardEvent): void {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const id = nodeIdOf(event.target);
      if (id === null) return;
      const next = mappingDiagramNeighbour(this.wizardDiagram, id, event.key);
      if (!next) return;
      event.preventDefault();
      document.getElementById(this.diagramDomId(next))?.focus();
    },

    /** Remembers which node has the focus, for the roving tab stop. */
    onDiagramFocus(event: FocusEvent): void {
      const id = nodeIdOf(event.target);
      if (id !== null) this.wizardDiagramFocusId = id;
    },

    /** Draws the lines into the `<svg>` (Alpine templates do not render inside SVG). Called from an `x-effect`. */
    drawWizardDiagram(): void {
      const svg = this.$refs.mappingDiagramEdges;
      if (!svg) return;
      drawMappingDiagram(svg, this.wizardDiagram.edges);
    },

    /** The accessible name of the button that leads from the details to a row. */
    diagramRowLabel(row: DiagramRow | null): string {
      return row ? `Go to ${ROW_NOUNS[row.stage]} row ${row.index + 1} in the table` : '';
    },

    /** Shows the row of the table and focuses it; the draft stays as it is. */
    openDiagramRow(row: DiagramRow): void {
      this.focusWizardControl(row.stage, row.focusId);
    },

    /** The border of a node: the selected one stands out, an unrelated one is quieter, one without a row is dashed. */
    diagramNodeClass(node: DiagramNode): string {
      const border = node.selected ? 'border-fg ring-1 ring-fg'
        : node.dimmed ? 'border-slate-800 hover:border-slate-500' : 'border-slate-700 hover:border-slate-500';
      return node.mapped ? border : `${border} border-dashed`;
    },
  } satisfies ThisType<App>;
}
