import { describe, it, expect } from 'vitest';
import type { ArtifactRef, RawArtifact } from '../src/planning-repo/types.ts';
import { HANDLERS } from '../src/planning-repo/handlers/index.ts';
import { GenericMarkdownHandler } from '../src/planning-repo/handlers/generic.ts';
import { MilestoneAuditHandler } from '../src/planning-repo/handlers/milestone-audit.ts';
import { StateHandler } from '../src/planning-repo/handlers/state.ts';
import { RoadmapHandler } from '../src/planning-repo/handlers/roadmap.ts';
import { RequirementsHandler } from '../src/planning-repo/handlers/requirements.ts';
import { PlanHandler } from '../src/planning-repo/handlers/plan.ts';
import { SummaryHandler } from '../src/planning-repo/handlers/summary.ts';
import { ContextHandler } from '../src/planning-repo/handlers/context.ts';
import { JsonConfigHandler } from '../src/planning-repo/handlers/json-config.ts';
import { WindowsHandler } from '../src/planning-repo/handlers/windows.ts';
import { MilestonesHandler } from '../src/planning-repo/handlers/milestones.ts';
import type { MilestoneEntry } from '../src/planning-repo/handlers/milestones.ts';
import { RetrospectiveHandler } from '../src/planning-repo/handlers/retrospective.ts';
import type { RetrospectiveEntry } from '../src/planning-repo/handlers/retrospective.ts';
import { parseWithRegistry } from '../src/planning-repo/registry.ts';
import { WarningCollector } from '../src/planning-repo/warnings.ts';
import { InMemoryPlanningFilesystem } from '../src/planning-fs/in-memory-fs.ts';

function ref(path: string, overrides: Partial<ArtifactRef> = {}): ArtifactRef {
  return {
    path,
    kind: 'unknown',
    fileClass: 'text',
    sizeBytes: 0,
    location: 'root',
    phaseIdentity: null,
    milestoneVersion: null,
    quickTaskId: null,
    ...overrides,
  };
}

function raw(path: string, content: string): RawArtifact {
  return { path, content, mtimeMs: 0, size: content.length };
}

describe('StateHandler', () => {
  it('parses a STATE.md with only the three template-guaranteed keys', () => {
    const content = `---\ngsd_state_version: '1.0'\nstatus: planning\nprogress:\n  total_phases: 0\n---\n\n# Project State\n`;
    const result = StateHandler.parse(
      raw('.planning/STATE.md', content),
      ref('.planning/STATE.md'),
    );
    expect(result.frontmatter.gsd_state_version).toBe('1.0');
    expect(result.frontmatter.status).toBe('planning');
    expect(result.frontmatter.milestone).toBeUndefined();
  });

  it('exposes conventional and unknown frontmatter keys unchanged', () => {
    const content = `---\ngsd_state_version: '1.0'\nstatus: executing\nmilestone: v2.0\nphase_numbering: restarts-per-milestone\nsome_future_key: surprise\n---\n\n# Project State\n`;
    const result = StateHandler.parse(
      raw('.planning/STATE.md', content),
      ref('.planning/STATE.md'),
    );
    expect(result.frontmatter.milestone).toBe('v2.0');
    expect(result.frontmatter.phase_numbering).toBe('restarts-per-milestone');
    expect(result.frontmatter.some_future_key).toBe('surprise');
  });

  it('splits the body into ordered sections and extracts the Quick Tasks Completed table', () => {
    const content = `# Project State\n\n## Current Position\ntext\n\n## Accumulated Context\n\n### Quick Tasks Completed\n\n| # | Description | Status |\n|---|---|---|\n| 1 | Add toggle | Needs Review |\n`;
    const result = StateHandler.parse(
      raw('.planning/STATE.md', content),
      ref('.planning/STATE.md'),
    );
    const sections = result.structured?.sections as { heading: string }[];
    expect(sections.map((s) => s.heading)).toEqual(['Current Position', 'Accumulated Context']);
  });
});

describe('RoadmapHandler', () => {
  const roadmap = `# Roadmap: Demo\n\n## Phases\n\n- [ ] **Phase 1: Foundation** - one-liner\n\n## Phase Details\n\n### Phase 1: Foundation\n**Goal**: Ship the base layer\n**Depends on**: Nothing (first phase)\n**Requirements**: [AUTH-01, AUTH-02]\n**Success Criteria** (what must be TRUE):\n  1. User can sign in\n  2. Session persists\n**Plans**: 2 plans\n\nPlans:\n- [x] 01-01: Schema\n- [ ] 01-02: API\n`;

  it('extracts number, name, goal, depends-on, requirement ids, success criteria, and plan checklist', () => {
    const result = RoadmapHandler.parse(
      raw('.planning/ROADMAP.md', roadmap),
      ref('.planning/ROADMAP.md'),
    );
    const phases = result.structured?.phases as {
      number: string;
      name: string;
      goal: string | null;
      dependsOnRaw: string | null;
      requirementIds: string[];
      successCriteria: string[];
      plans: { id: string; checked: boolean }[];
    }[];
    expect(phases).toHaveLength(1);
    expect(phases[0]).toMatchObject({
      number: '1',
      name: 'Foundation',
      goal: 'Ship the base layer',
      dependsOnRaw: 'Nothing (first phase)',
      requirementIds: ['AUTH-01', 'AUTH-02'],
      successCriteria: ['User can sign in', 'Session persists'],
    });
    expect(phases[0].plans).toEqual([
      { id: '01-01', description: 'Schema', checked: true },
      { id: '01-02', description: 'API', checked: false },
    ]);
  });

  it('treats bracketed and unbracketed requirement lists identically', () => {
    const bracketed = RoadmapHandler.parse(
      raw('.planning/ROADMAP.md', '### Phase 1: X\n**Requirements**: [A-01, A-02]\n'),
      ref('.planning/ROADMAP.md'),
    );
    const unbracketed = RoadmapHandler.parse(
      raw('.planning/ROADMAP.md', '### Phase 1: X\n**Requirements**: A-01, A-02\n'),
      ref('.planning/ROADMAP.md'),
    );
    const bracketedIds = (bracketed.structured?.phases as { requirementIds: string[] }[])[0]
      .requirementIds;
    const unbracketedIds = (unbracketed.structured?.phases as { requirementIds: string[] }[])[0]
      .requirementIds;
    expect(bracketedIds).toEqual(['A-01', 'A-02']);
    expect(unbracketedIds).toEqual(['A-01', 'A-02']);
  });

  it('captures the ASCII dependency-shape block verbatim without deriving a graph', () => {
    const content = `## Phase Details\n\n**Dependency shape:**\n\`\`\`\nPhase 1 --> Phase 2\n              |\n              v\n           Phase 3\n\`\`\`\n`;
    const result = RoadmapHandler.parse(
      raw('.planning/ROADMAP.md', content),
      ref('.planning/ROADMAP.md'),
    );
    expect(result.structured?.dependencyShape).toContain('Phase 1 --> Phase 2');
    expect(typeof result.structured?.dependencyShape).toBe('string');
  });

  // WR-02 regression: an archived milestone's own dependency-shape diagram must never be
  // surfaced as the live milestone's, even when the archived <details> block appears earlier
  // in the document than the live phase content.
  it('surfaces the live dependency shape, not an archived milestone diagram that appears first', () => {
    const content = `## Phases\n\n<details>\n<summary>✅ v1.0 MVP (Phases 1-4) - SHIPPED 2025-01-01</summary>\n\n### Phase 1: Foundation\n**Goal**: Ship it\n\n**Dependency shape:**\n\`\`\`\nARCHIVED_MARKER Phase 1 --> Phase 2\n\`\`\`\n\nPlans:\n- [x] 01-01: Only plan\n\n</details>\n\n### Phase 5: Current\n**Goal**: Next thing\n\n**Dependency shape:**\n\`\`\`\nLIVE_MARKER Phase 5 --> Phase 6\n\`\`\`\n`;
    const result = RoadmapHandler.parse(
      raw('.planning/ROADMAP.md', content),
      ref('.planning/ROADMAP.md'),
    );
    expect(result.structured?.dependencyShape).toContain('LIVE_MARKER');
    expect(result.structured?.dependencyShape).not.toContain('ARCHIVED_MARKER');
  });

  it('yields one milestone group per <details> block, keyed on its <summary> text', () => {
    const content = `## Phases\n\n<details>\n<summary>✅ v1.0 MVP (Phases 1-4) - SHIPPED 2025-01-01</summary>\n\n### Phase 1: Foundation\n**Goal**: Ship it\n\nPlans:\n- [x] 01-01: Only plan\n\n</details>\n\n### Phase 5: Current\n**Goal**: Next thing\n`;
    const result = RoadmapHandler.parse(
      raw('.planning/ROADMAP.md', content),
      ref('.planning/ROADMAP.md'),
    );
    const groups = result.structured?.milestoneGroups as {
      summary: string;
      version: string | null;
      phases: { number: string }[];
    }[];
    expect(groups).toHaveLength(1);
    expect(groups[0].summary).toContain('v1.0 MVP');
    expect(groups[0].version).toBe('v1.0');
    expect(groups[0].phases.map((p) => p.number)).toEqual(['1']);
    // The live phase outside the <details> block is not duplicated into the archived group.
    const livePhases = result.structured?.phases as { number: string }[];
    expect(livePhases.map((p) => p.number)).toEqual(['5']);
  });

  it('reads a bare-major version out of a <details> summary', () => {
    const content = `## Phases\n\n<details>\n<summary>✅ v1 Realtime Engine + Design System (Phases 1-5): SHIPPED 2026-11-22</summary>\n\n### Phase 1: Foundation\n**Goal**: Ship it\n\n</details>\n`;
    const result = RoadmapHandler.parse(raw('.planning/ROADMAP.md', content), ref('.planning/ROADMAP.md'));
    const groups = result.structured?.milestoneGroups as { version: string | null }[];
    expect(groups[0].version).toBe('v1');
  });

  it('yields no version for a summary without a standalone v-token', () => {
    const content = `## Phases\n\n<details>\n<summary>Archived dev2 notes</summary>\n\n### Phase 1: Foundation\n**Goal**: Ship it\n\n</details>\n`;
    const result = RoadmapHandler.parse(raw('.planning/ROADMAP.md', content), ref('.planning/ROADMAP.md'));
    const groups = result.structured?.milestoneGroups as { version: string | null }[];
    expect(groups[0].version).toBeNull();
  });

  // WR-01 regression: an interior non-`Phase N:` heading (e.g. a hand-authored `#### Notes`
  // subsection) must NOT close the current phase block — everything up to the NEXT `Phase N:`
  // heading belongs to the current phase, including fields that appear after the interior heading.
  it('does not truncate a phase block at an interior non-Phase heading', () => {
    const content = `### Phase 1: Foundation\n**Goal**: Ship it\n\n#### Notes\nSome ad hoc notes here.\n\n**Requirements**: [AUTH-01]\n**Success Criteria** (what must be TRUE):\n  1. User can sign in\n\nPlans:\n- [x] 01-01: Schema\n`;
    const result = RoadmapHandler.parse(
      raw('.planning/ROADMAP.md', content),
      ref('.planning/ROADMAP.md'),
    );
    const phases = result.structured?.phases as {
      number: string;
      goal: string | null;
      requirementIds: string[];
      successCriteria: string[];
      plans: { id: string }[];
      roadmapComplete: boolean | null;
    }[];
    expect(phases).toHaveLength(1);
    expect(phases[0].goal).toBe('Ship it');
    expect(phases[0].requirementIds).toEqual(['AUTH-01']);
    expect(phases[0].successCriteria).toEqual(['User can sign in']);
    expect(phases[0].plans).toEqual([{ id: '01-01', description: 'Schema', checked: true }]);
    expect(phases[0].roadmapComplete).toBe(true);
  });

  it('parses current GSD PLAN.md checklist spelling and preserves its authored description', () => {
    const content = `### Phase 4: Delivery\n**Goal**: Ship it\n\nPlans:\n\n- [x] 04-01-PLAN.md — Prove the delivery path.\n- [ ] **04-02-PLAN.md** — Finish the reader.\n`;
    const result = RoadmapHandler.parse(
      raw('.planning/ROADMAP.md', content),
      ref('.planning/ROADMAP.md'),
    );
    const phases = result.structured?.phases as {
      plans: { id: string; description: string; checked: boolean }[];
      roadmapComplete: boolean | null;
    }[];

    expect(phases[0].plans).toEqual([
      { id: '04-01', description: 'Prove the delivery path.', checked: true },
      { id: '04-02', description: 'Finish the reader.', checked: false },
    ]);
    expect(phases[0].roadmapComplete).toBe(false);
  });

  it('parses a description-less checklist line as its own entry with no description, never stealing the next line', () => {
    // Real GSD shape (another project, v1.0 Phase 4): some plan lines carry no
    // trailing description at all. \s* around the separator previously matched
    // \n, and a bare hyphen counted as a valid separator, so a description-less
    // line's match would backtrack across the newline and swallow the *next*
    // list item's entire line as its own "description" — starving that next
    // plan of its own match.
    const content = `### Phase 4: Delivery\n**Goal**: Ship it\n\nPlans:\n\n- [x] 04-01-PLAN.md\n- [x] 04-02-PLAN.md\n- [x] 04-13-PLAN.md — Real description here.\n`;
    const result = RoadmapHandler.parse(
      raw('.planning/ROADMAP.md', content),
      ref('.planning/ROADMAP.md'),
    );
    const phases = result.structured?.phases as {
      plans: { id: string; description: string; checked: boolean }[];
    }[];

    expect(phases[0].plans).toEqual([
      { id: '04-01', description: '', checked: true },
      { id: '04-02', description: '', checked: true },
      { id: '04-13', description: 'Real description here.', checked: true },
    ]);
  });

  it('parses a lone description-less checklist line at the end of a list without garbage from its own filename suffix', () => {
    // Isolated bare line, nothing after it: the same backtrack previously grabbed
    // the hyphen inside its own "-PLAN.md" suffix as the separator, leaving a
    // spurious description of "PLAN.md".
    const content = `### Phase 4: Delivery\n**Goal**: Ship it\n\nPlans:\n\n- [x] 04-07-PLAN.md\n`;
    const result = RoadmapHandler.parse(
      raw('.planning/ROADMAP.md', content),
      ref('.planning/ROADMAP.md'),
    );
    const phases = result.structured?.phases as {
      plans: { id: string; description: string; checked: boolean }[];
    }[];

    expect(phases[0].plans).toEqual([{ id: '04-07', description: '', checked: true }]);
  });

  // 0YP-01: a per-milestone ROADMAP.md snapshot (milestones/vX.Y-ROADMAP.md) is claimed by
  // RoadmapHandler and parses through the same flat-phases path a per-milestone file's lack of a
  // <details> wrapper naturally produces — milestoneGroups stays empty.
  it('claims a milestone-root vX.Y-ROADMAP.md ref and yields flat phases with empty milestoneGroups', () => {
    const milestoneRef = ref('.planning/milestones/v1.0-ROADMAP.md', {
      location: 'milestone-root',
      kind: 'roadmap',
      milestoneVersion: 'v1.0',
    });
    expect(RoadmapHandler.match(milestoneRef)).toBe(true);

    const content = `### Phase 1: Bootstrap\n**Goal**: Ship the base layer\n`;
    const result = RoadmapHandler.parse(raw('.planning/milestones/v1.0-ROADMAP.md', content), milestoneRef);
    const phases = result.structured?.phases as { number: string; name: string }[];
    expect(phases).toHaveLength(1);
    expect(phases[0]).toMatchObject({ number: '1', name: 'Bootstrap' });
    expect(result.structured?.milestoneGroups).toEqual([]);
  });

  // 0YP-01 negative: other milestone-root document tokens (REQUIREMENTS, MILESTONE-AUDIT) are not
  // claimed by RoadmapHandler. quick-261006-iz7: the REQUIREMENTS snapshot now resolves to
  // RequirementsHandler (a read-only lookup for the SUMMARY page's requirement previews); the
  // MILESTONE-AUDIT file falls to MilestoneAuditHandler (Phase 9, 09-14), still not the roadmap's.
  it('does not claim milestone-root REQUIREMENTS or MILESTONE-AUDIT files for the roadmap', () => {
    const reqRef = ref('.planning/milestones/v1.0-REQUIREMENTS.md', {
      location: 'milestone-root',
      kind: 'requirements',
      milestoneVersion: 'v1.0',
    });
    const auditRef = ref('.planning/milestones/v1.0-MILESTONE-AUDIT.md', {
      location: 'milestone-root',
      kind: 'milestone-audit',
      milestoneVersion: 'v1.0',
    });
    expect(RoadmapHandler.match(reqRef)).toBe(false);
    expect(RoadmapHandler.match(auditRef)).toBe(false);
    expect(HANDLERS.find((h) => h.match(reqRef))).toBe(RequirementsHandler);
    expect(HANDLERS.find((h) => h.match(auditRef))).toBe(MilestoneAuditHandler);
  });
});

describe('RoadmapHandler — phase overview line', () => {
  type Block = { number: string; plans: unknown[]; phaseLineChecked: boolean | null; roadmapComplete: boolean | null };
  const parseRoadmap = (content: string) =>
    RoadmapHandler.parse(raw('.planning/ROADMAP.md', content), ref('.planning/ROADMAP.md'));
  const livePhases = (content: string) => parseRoadmap(content).structured?.phases as Block[];
  const groupPhases = (content: string) =>
    (parseRoadmap(content).structured?.milestoneGroups as { phases: Block[] }[])[0].phases;
  const states = (b: Block) => [b.phaseLineChecked, b.roadmapComplete];

  it('reads an unticked bold phase line as incomplete even when every plan box is ticked', () => {
    const [b] = livePhases(
      `## Phases\n\n- [ ] **Phase 3: Synced Playback** - Server-owned timeline\n\n## Phase Details\n\n### Phase 3: Synced Playback\n**Goal**: Sync\n\nPlans:\n- [x] 03-01-PLAN.md — One\n- [x] 03-02-PLAN.md — Two\n`,
    );
    expect(b.plans).toHaveLength(2);
    expect(states(b)).toEqual([false, false]);
  });

  it('reads a ticked phase line as complete even with an unticked plan box, or no plan checklist at all', () => {
    const [a, c] = livePhases(
      `## Phases\n\n- [x] **Phase 1: Foundation** - desc (completed 2026-01-30)\n- [x] **Phase 2: Bare** - desc\n\n## Phase Details\n\n### Phase 1: Foundation\nPlans:\n- [ ] 01-01-PLAN.md — One\n\n### Phase 2: Bare\n**Goal**: Nothing listed\n`,
    );
    expect(states(a)).toEqual([true, true]);
    expect(states(c)).toEqual([true, true]);
  });

  it('keeps the plan-checkbox rule when the roadmap has no overview line for the phase', () => {
    const [done, open, bare] = livePhases(
      `### Phase 1: A\nPlans:\n- [x] 01-01: One\n\n### Phase 2: B\nPlans:\n- [x] 02-01: One\n- [ ] 02-02: Two\n\n### Phase 3: C\n**Goal**: none\n`,
    );
    expect(states(done)).toEqual([null, true]);
    expect(states(open)).toEqual([null, false]);
    expect(states(bare)).toEqual([null, null]);
  });

  it('reads the plain form inside a <details> group, scoped to that group only', () => {
    const content = `## Phases\n\n<details>\n<summary>✅ v1.0 MVP</summary>\n\n- [x] Phase 2: Name (3/3 plans) — completed 2026-01-01\n\n### Phase 2: Name\n**Goal**: x\n\n</details>\n\n### Phase 2: Other\n**Goal**: live\n`;
    expect(states(groupPhases(content)[0])).toEqual([true, true]);
    expect(states(livePhases(content)[0])).toEqual([null, null]);
  });

  it('does not let a live phase line reach an archived block', () => {
    const content = `- [x] **Phase 1: Live** - d\n\n<details>\n<summary>v1.0</summary>\n\n### Phase 1: Archived\nPlans:\n- [ ] 01-01: One\n\n</details>\n\n### Phase 1: Live\n`;
    expect(states(groupPhases(content)[0])).toEqual([null, false]);
    expect(states(livePhases(content)[0])).toEqual([true, true]);
  });

  it('matches decimal and zero-padded numbers by GSD phase-number comparison', () => {
    const [hot, one] = livePhases(
      `- [ ] **Phase 2.1: Hotfix** (INSERTED) - desc\n- [x] **Phase 01: One**\n\n### Phase 2.1: Hotfix (INSERTED)\nPlans:\n- [x] 02.1-01: Fix\n\n### Phase 1: One\n`,
    );
    expect(states(hot)).toEqual([false, false]);
    expect(states(one)).toEqual([true, true]);
  });

  it('keeps 2.1 and 2.10 apart', () => {
    const [a, b] = livePhases(`- [ ] **Phase 2.1: A**\n- [x] **Phase 2.10: B**\n\n### Phase 2.1: A\n\n### Phase 2.10: B\n`);
    expect(states(a)).toEqual([false, false]);
    expect(states(b)).toEqual([true, true]);
  });

  it('never reads a version-prefixed archive line as the current milestone phase', () => {
    const [b] = livePhases(`- [x] v1.0 Phase 1: Old (3/3 plans)\n\n### Phase 1: Now\nPlans:\n- [ ] 01-01: One\n`);
    expect(states(b)).toEqual([null, false]);
  });

  it('defers to the plan rule when two overview lines for the same phase disagree', () => {
    const [b] = livePhases(`- [x] **Phase 4: Dup** - a\n- [ ] **Phase 4: Dup** - b\n\n### Phase 4: Dup\nPlans:\n- [x] 04-01: One\n`);
    expect(states(b)).toEqual([null, true]);
  });

  it('does not read a checkbox inside another phase body as a phase line', () => {
    const [b] = livePhases(`### Phase 1: One\n- [x] Phase 9: shaped like a line\n\n### Phase 9: Nine\n`);
    expect(b.number).toBe('1');
    const phases = livePhases(`### Phase 1: One\n- [x] Phase 9: shaped like a line\n\n### Phase 9: Nine\n`);
    expect(states(phases[1])).toEqual([null, null]);
  });

  it('stays total on pathological input', () => {
    const noise = '- [x] ' + '*'.repeat(5000) + ' Phase ' + '1.'.repeat(3000) + '\n' + '- [ ]\n- [x] **Phase\n';
    expect(() => parseRoadmap(noise)).not.toThrow();
  });
});

describe('RequirementsHandler', () => {
  const content = `# Requirements: Demo\n\n## v1 Requirements\n\n### Authentication\n\n- [ ] **AUTH-01**: User can sign up\n- [x] **AUTH-02**: User can sign in\n\n## v2 Requirements\n\n### Notifications\n\n- **NOTF-01**: User gets notified\n\n## Out of Scope\n\n| Feature | Reason |\n|---|---|\n| Video posts | Too costly |\n\n## Traceability\n\n| Requirement | Phase | Status |\n|---|---|---|\n| AUTH-01 | Phase 1 | Pending |\n`;

  it('yields requirement items with id, category, text, tier, and checked state', () => {
    const result = RequirementsHandler.parse(
      raw('.planning/REQUIREMENTS.md', content),
      ref('.planning/REQUIREMENTS.md'),
    );
    const items = result.structured?.items as {
      id: string;
      category: string;
      text: string;
      tier: string;
      checked: boolean | null;
    }[];
    expect(items).toEqual([
      {
        id: 'AUTH-01',
        category: 'Authentication',
        text: 'User can sign up',
        tier: 'v1',
        checked: false,
      },
      {
        id: 'AUTH-02',
        category: 'Authentication',
        text: 'User can sign in',
        tier: 'v1',
        checked: true,
      },
      {
        id: 'NOTF-01',
        category: 'Notifications',
        text: 'User gets notified',
        tier: 'v2',
        checked: null,
      },
    ]);
  });

  it('yields the out-of-scope table and the traceability table', () => {
    const result = RequirementsHandler.parse(
      raw('.planning/REQUIREMENTS.md', content),
      ref('.planning/REQUIREMENTS.md'),
    );
    expect(result.structured?.outOfScope).toEqual([
      { feature: 'Video posts', reason: 'Too costly' },
    ]);
    expect(result.structured?.traceability).toEqual([
      { requirementId: 'AUTH-01', phase: 'Phase 1', status: 'Pending' },
    ]);
  });

  // quick-261006-iz7: archived vX.Y-REQUIREMENTS.md snapshots parse through the same handler, and a
  // wrapped item line is joined onto its item.
  it('claims a milestone-root vX.Y-REQUIREMENTS.md snapshot and the root file, not a MILESTONE-AUDIT', () => {
    const snapshot = ref('.planning/milestones/v1.1-REQUIREMENTS.md', { location: 'milestone-root', kind: 'requirements', milestoneVersion: 'v1.1' });
    const audit = ref('.planning/milestones/v1.1-MILESTONE-AUDIT.md', { location: 'milestone-root', kind: 'milestone-audit', milestoneVersion: 'v1.1' });
    expect(RequirementsHandler.match(snapshot)).toBe(true);
    expect(RequirementsHandler.match(ref('.planning/REQUIREMENTS.md'))).toBe(true);
    expect(RequirementsHandler.match(audit)).toBe(false);
  });

  it('joins an indented continuation line onto its item with one space and leaves single lines alone', () => {
    const wrapped = `# Requirements\n\n## v1 Requirements\n\n### Views\n\n- [x] **VIEW-01**: Each artifact type renders through a view selected for that type, rather than one\n      undifferentiated reader\n- [ ] **VIEW-02**: Single line\n\n- [ ] **VIEW-03**: After a blank\n  continued\n  twice\n`;
    const result = RequirementsHandler.parse(raw('.planning/milestones/v1.1-REQUIREMENTS.md', wrapped), ref('.planning/milestones/v1.1-REQUIREMENTS.md', { location: 'milestone-root', kind: 'requirements' }));
    const items = result.structured?.items as { id: string; text: string }[];
    expect(items.map((i) => [i.id, i.text])).toEqual([
      ['VIEW-01', 'Each artifact type renders through a view selected for that type, rather than one undifferentiated reader'],
      ['VIEW-02', 'Single line'],
      ['VIEW-03', 'After a blank continued twice'],
    ]);
  });
});

describe('PlanHandler', () => {
  it('lifts nested must_haves frontmatter and keeps the body verbatim with pseudo-XML tags untouched', () => {
    const content = `---\nphase: 01\nplan: 01\nmust_haves:\n  truths:\n    - "A truth"\n  artifacts:\n    - path: src/x.ts\n---\n\n<tasks>\n<task type="auto">\n<name>Task 1</name>\n</task>\n</tasks>\n`;
    const planRef = ref('.planning/phases/01-x/01-01-PLAN.md', { location: 'phase', kind: 'plan' });
    const result = PlanHandler.parse(raw(planRef.path, content), planRef);
    expect((result.frontmatter.must_haves as { truths: string[] }).truths).toEqual(['A truth']);
    expect(result.body).toContain('<task type="auto">');
    expect(result.body).toContain('<name>Task 1</name>');
  });
});

describe('SummaryHandler', () => {
  it('distinguishes an absent coverage key from an empty coverage array', () => {
    const withCoverage = SummaryHandler.parse(
      raw('x', '---\nphase: 01\nplan: 01\ncoverage: []\n---\n\nbody\n'),
      ref('.planning/phases/01-x/01-01-SUMMARY.md', { location: 'phase', kind: 'summary' }),
    );
    const withoutCoverage = SummaryHandler.parse(
      raw('x', '---\nphase: 01\nplan: 01\n---\n\nbody\n'),
      ref('.planning/phases/01-x/01-01-SUMMARY.md', { location: 'phase', kind: 'summary' }),
    );
    expect(withCoverage.frontmatter.coverage).toEqual([]);
    expect(withoutCoverage.frontmatter.coverage).toBeUndefined();
  });

  // quick-261006-iz7: the quick-task twins are claimed too; research/SUMMARY.md and a quick PLAN
  // are not.
  it('claims phase, archived-phase, quick and archived-quick summaries only', () => {
    const phase = ref('.planning/phases/01-x/01-01-SUMMARY.md', { location: 'phase', kind: 'summary' });
    const archived = ref('.planning/milestones/v1.0-phases/01-x/01-01-SUMMARY.md', { location: 'archived-phase', kind: 'summary' });
    const quick = ref('.planning/quick/260101-abc-x/260101-abc-SUMMARY.md', { location: 'quick', kind: 'summary' });
    const archivedQuick = ref('.planning/milestones/v1.0-quick/260101-abc-x/260101-abc-SUMMARY.md', { location: 'milestone-root', kind: 'summary' });
    const research = ref('.planning/research/SUMMARY.md', { location: 'research', kind: 'summary' });
    const other = ref('.planning/other/SUMMARY.md', { location: 'other', kind: 'summary' });
    const quickPlan = ref('.planning/quick/260101-abc-x/260101-abc-PLAN.md', { location: 'quick', kind: 'plan' });
    for (const claimed of [phase, archived, quick, archivedQuick]) expect(SummaryHandler.match(claimed)).toBe(true);
    for (const rejected of [research, other, quickPlan]) expect(SummaryHandler.match(rejected)).toBe(false);
    expect(HANDLERS.find((h) => h.match(quick))).toBe(SummaryHandler);
    expect(HANDLERS.find((h) => h.match(archivedQuick))).toBe(SummaryHandler);
    expect(HANDLERS.find((h) => h.match(research))).not.toBe(SummaryHandler);
  });

  it('adds structured.summary with pathPhase and quickId and keeps the base shape', () => {
    const body = '---\nphase: 01-x\nplan: 01\n---\n\n# Phase 1 Plan 01: Thing Summary\n\n**One liner.**\n\n## Accomplishments\n\n- First — thing\n';
    const phase = SummaryHandler.parse(
      raw('x', body),
      ref('.planning/phases/01-x/01-01-SUMMARY.md', {
        location: 'phase',
        kind: 'summary',
        phaseIdentity: { milestoneVersion: null, number: '01', projectCode: null, slug: 'x' },
      }),
    );
    expect(phase.title).toBe('Phase 1 Plan 01: Thing Summary');
    expect(phase.frontmatter.phase).toBe('01-x');
    const summary = phase.structured?.summary as { oneLiner: string; pathPhase: unknown; quickId: unknown; accomplishments: unknown[] };
    expect(summary.oneLiner).toBe('One liner.');
    expect(summary.pathPhase).toEqual({ number: '01', slug: 'x' });
    expect(summary.quickId).toBeNull();
    expect(summary.accomplishments).toHaveLength(1);
    const live = SummaryHandler.parse(raw('x', body), ref('.planning/quick/260101-abc-x/260101-abc-SUMMARY.md', { location: 'quick', kind: 'summary', quickTaskId: '260101-abc' }));
    expect((live.structured?.summary as { quickId: string; pathPhase: unknown }).quickId).toBe('260101-abc');
    expect((live.structured?.summary as { pathPhase: unknown }).pathPhase).toBeNull();
    const archivedQuick = SummaryHandler.parse(raw('x', body), ref('.planning/milestones/v1.0-quick/260101-abc-x/260101-abc-SUMMARY.md', { location: 'milestone-root', kind: 'summary' }));
    expect((archivedQuick.structured?.summary as { quickId: string }).quickId).toBe('260101-abc');
  });
});

describe('ContextHandler', () => {
  it('parses a CONTEXT.md with no frontmatter and yields its six tag sections', () => {
    const content = `# Phase 1 - Context\n\n<domain>\nBoundary text\n</domain>\n<decisions>\nD-01\n</decisions>\n<specifics>\nNone\n</specifics>\n<canonical_refs>\nrefs\n</canonical_refs>\n<code_context>\ncode\n</code_context>\n<deferred>\nnothing\n</deferred>\n`;
    const contextRef = ref('.planning/phases/01-x/01-CONTEXT.md', {
      location: 'phase',
      kind: 'context',
    });
    const result = ContextHandler.parse(raw(contextRef.path, content), contextRef);
    expect(Object.keys(result.frontmatter)).toHaveLength(0);
    const sections = result.structured?.sections as Record<string, string | null>;
    expect(Object.keys(sections).sort()).toEqual([
      'canonical_refs',
      'code_context',
      'decisions',
      'deferred',
      'domain',
      'specifics',
    ]);
    expect(sections.domain).toBe('Boundary text');
  });

  it('populates structured.decisions from a two-bullet <decisions> tag body', () => {
    const content = `# Phase 1 - Context\n\n<domain>\nBoundary text\n</domain>\n<decisions>\n- **D-01:** First decision text.\n- **D-02:** Second decision text.\n</decisions>\n<specifics>\nNone\n</specifics>\n<canonical_refs>\nrefs\n</canonical_refs>\n<code_context>\ncode\n</code_context>\n<deferred>\nnothing\n</deferred>\n`;
    const contextRef = ref('.planning/phases/01-x/01-CONTEXT.md', {
      location: 'phase',
      kind: 'context',
    });
    const result = ContextHandler.parse(raw(contextRef.path, content), contextRef);
    const decisions = result.structured?.decisions as { id: string; text: string }[];
    expect(decisions).toEqual([
      { id: 'D-01', text: 'First decision text.' },
      { id: 'D-02', text: 'Second decision text.' },
    ]);
  });
});

describe('JsonConfigHandler', () => {
  it('round-trips a key nested two levels inside an unknown namespace unchanged', () => {
    const content = JSON.stringify({ someFutureNamespace: { nested: { deep: 'value' } } });
    const result = JsonConfigHandler.parse(
      raw('.planning/config.json', content),
      ref('.planning/config.json', { kind: 'config' }),
    );
    const namespace = result.frontmatter.someFutureNamespace as { nested: { deep: string } };
    expect(namespace.nested.deep).toBe('value');
  });

  it('preserves a polymorphic parallelization value shaped as an object rather than a boolean', () => {
    const content = JSON.stringify({ parallelization: { enabled: true, maxAgents: 4 } });
    const result = JsonConfigHandler.parse(
      raw('.planning/config.json', content),
      ref('.planning/config.json', { kind: 'config' }),
    );
    expect(result.frontmatter.parallelization).toEqual({ enabled: true, maxAgents: 4 });
  });

  it('strips a __proto__-named key without polluting any object prototype', () => {
    const content = '{"__proto__": {"polluted": true}, "safe": 1}';
    const result = JsonConfigHandler.parse(
      raw('.planning/config.json', content),
      ref('.planning/config.json', { kind: 'config' }),
    );
    expect(result.frontmatter.safe).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(result.frontmatter, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('parses an empty config object into an empty map with zero warnings', () => {
    const result = JsonConfigHandler.parse(
      raw('.planning/config.json', '{}'),
      ref('.planning/config.json', { kind: 'config' }),
    );
    expect(result.frontmatter).toEqual({});
    expect(result.warning).toBeUndefined();
  });

  it('redacts a secret that a later duplicate key shadows in a config.json that parses (CR-01)', () => {
    const content = '{"brave_search":"SECRETSECRET1234","brave_search":true}';
    const result = JsonConfigHandler.parse(
      raw('.planning/config.json', content),
      ref('.planning/config.json', { kind: 'config' }),
    );
    expect(result.warning).toBeUndefined();
    expect(result.body).not.toContain('SECRETSECRET1234');
    expect(result.body).toContain('****1234');
    expect(JSON.stringify(result.frontmatter)).not.toContain('SECRETSECRET1234');
  });

  it('redacts a shadowed secret whose key is spelled with an escape (CR-01)', () => {
    const content = '{"brave\\u005fsearch":"SECRETSECRET1234","brave_search":false}';
    const result = JsonConfigHandler.parse(
      raw('.planning/config.json', content),
      ref('.planning/config.json', { kind: 'config' }),
    );
    expect(result.body).not.toContain('SECRETSECRET1234');
  });

  describe('a masked config.json keeps its layout as written (D-01, 12-06)', () => {
    const parseConfig = (content: string) =>
      JsonConfigHandler.parse(raw('.planning/config.json', content), ref('.planning/config.json', { kind: 'config' }));

    it('keeps every line of the file, with the secret masked in place on its own line', () => {
      const content = [
        '{',
        '    "mode": "interactive",',
        '    "workflow": { "research": true, "tags": ["a", "b"] },',
        '',
        '    "parallelization": true,',
        '    "brave_search":   "SECRETSECRET1234",',
        '    "exa_search": false',
        '}',
        '',
      ].join('\n');
      const result = parseConfig(content);
      const lines = result.body.split('\n');
      expect(lines).toHaveLength(content.split('\n').length);
      expect(lines[5]).toBe('    "brave_search":   "****1234",');
      expect(lines.filter((_line, index) => index !== 5)).toEqual(content.split('\n').filter((_line, index) => index !== 5));
      expect(result.body).not.toContain('SECRETSECRET1234');
      expect((result.frontmatter as { brave_search: string }).brave_search).toBe('****1234');
    });

    it('falls back to the two-space re-formatted masked JSON for a secret nested in an object', () => {
      const content = '{"mode":"interactive","brave_search":{"token":"NESTEDSECRET9999"},"other":1}';
      const result = parseConfig(content);
      expect(result.body).not.toContain('NESTEDSECRET9999');
      expect(result.body).toBe(`${JSON.stringify(result.frontmatter, null, 2)}\n`);
      expect(JSON.stringify(result.frontmatter)).not.toContain('NESTEDSECRET9999');
    });

    it('falls back for a secret nested in an array', () => {
      const content = '{"firecrawl":["NESTEDSECRET9999","second-one-8888"],"mode":"x"}';
      const result = parseConfig(content);
      expect(result.body).not.toContain('NESTEDSECRET9999');
      expect(result.body).not.toContain('second-one-8888');
      expect(result.body).toBe(`${JSON.stringify(result.frontmatter, null, 2)}\n`);
    });

    it('masks every copy of a duplicated secret key in the as-written body', () => {
      const content = '{\n  "brave_search": "FIRSTSECRET1111",\n  "mode": "x",\n  "brave_search": "SECONDSECRET2222"\n}\n';
      const result = parseConfig(content);
      expect(result.body).not.toContain('FIRSTSECRET1111');
      expect(result.body).not.toContain('SECONDSECRET2222');
      expect(result.body.split('\n')).toHaveLength(content.split('\n').length);
      expect(result.body).toContain('"brave_search": "****1111"');
      expect(result.body).toContain('"brave_search": "****2222"');
    });

    it('leaves a config with no secret byte-identical to the file', () => {
      const content = '{\n  "mode":   "interactive" ,\n\t"firecrawl": true\n}\n';
      expect(parseConfig(content).body).toBe(content);
    });
  });

  it('a HANDOFF.json with a trailing comma yields a structured-extraction warning, retains the raw text, and never throws', () => {
    const content = '{"version": "1.0", "phase": "01",}';
    expect(() =>
      JsonConfigHandler.parse(
        raw('.planning/HANDOFF.json', content),
        ref('.planning/HANDOFF.json', { kind: 'unknown' }),
      ),
    ).not.toThrow();
    const result = JsonConfigHandler.parse(
      raw('.planning/HANDOFF.json', content),
      ref('.planning/HANDOFF.json', { kind: 'unknown' }),
    );
    expect(result.warning?.stage).toBe('structured-extraction');
    expect(result.body).toBe(content);
  });
});

describe('GenericMarkdownHandler — absence is normal-path data, never a warning', () => {
  it('parses a frontmatter block with no keys as a well-formed empty map, no warning', () => {
    const result = GenericMarkdownHandler.parse(
      raw('x', '---\n---\n\nbody text\n'),
      ref('.planning/NOTES.md'),
    );
    expect(result.frontmatter).toEqual({});
    expect(result.warning).toBeUndefined();
    expect(result.body.trim()).toBe('body text');
  });

  it('parses a document with frontmatter and no body without a warning', () => {
    const result = GenericMarkdownHandler.parse(
      raw('x', '---\ntitle: Only Frontmatter\n---\n'),
      ref('.planning/NOTES.md'),
    );
    expect(result.frontmatter.title).toBe('Only Frontmatter');
    expect(result.warning).toBeUndefined();
    expect(result.body.trim()).toBe('');
  });
});

describe('WindowsHandler', () => {
  it('prefers the fenced JSON block over the markdown table when both are present', () => {
    const content = `---\nschema_version: 1\nopen_count: 1\n---\n\n# Windows\n\n| id | phase | kind |\n|---|---|---|\n| 1 | 01 | stub |\n\n\`\`\`json\n[{"id": 1, "phase": "01", "kind": "deviation"}]\n\`\`\`\n`;
    const result = WindowsHandler.parse(
      raw('.planning/WINDOWS.md', content),
      ref('.planning/WINDOWS.md', { kind: 'windows' }),
    );
    expect(result.frontmatter.schema_version).toBe(1);
    expect(result.structured?.rowSource).toBe('json');
    expect(result.structured?.rows).toEqual([{ id: 1, phase: '01', kind: 'deviation' }]);
  });

  // WR-02 regression: a malformed fenced JSON block — the "authoritative-shaped source" per this
  // file's own header comment — must surface a warning even though the table fallback silently
  // produces usable rows. Previously `extractFencedJson` discarded `tryParseJson`'s warning
  // entirely, so the corruption was invisible in both the artifact's own warnings and the flat
  // snapshot.warnings list.
  it('surfaces a structured-extraction warning when the fenced JSON block is malformed, while still falling back to the table', () => {
    const content = `---\nschema_version: 1\n---\n\n# Windows\n\n| id | phase | kind |\n|---|---|---|\n| 1 | 01 | stub |\n\n\`\`\`json\n[{"id": 1,}]\n\`\`\`\n`;
    const result = WindowsHandler.parse(
      raw('.planning/WINDOWS.md', content),
      ref('.planning/WINDOWS.md', { kind: 'windows' }),
    );
    expect(result.structured?.rowSource).toBe('table');
    expect(result.structured?.rows).toEqual([{ id: '1', phase: '01', kind: 'stub' }]);
    expect(result.warning?.stage).toBe('structured-extraction');
    expect(result.warning?.message).toBe('JSON failed to parse');
  });

  it('produces no warning when no fenced JSON block is present at all, falling back to the table', () => {
    const content = `---\nschema_version: 1\n---\n\n# Windows\n\n| id | phase | kind |\n|---|---|---|\n| 1 | 01 | stub |\n`;
    const result = WindowsHandler.parse(
      raw('.planning/WINDOWS.md', content),
      ref('.planning/WINDOWS.md', { kind: 'windows' }),
    );
    expect(result.structured?.rowSource).toBe('table');
    expect(result.warning).toBeUndefined();
  });
});

describe('MilestonesHandler', () => {
  const path = '.planning/MILESTONES.md';
  const entriesOf = (content: string): MilestoneEntry[] =>
    MilestonesHandler.parse(raw(path, content), ref(path)).structured?.entries as MilestoneEntry[];

  it('claims only the root MILESTONES.md', () => {
    expect(HANDLERS.find((h) => h.match(ref(path)))).toBe(MilestonesHandler);
    expect(MilestonesHandler.match(ref('.planning/milestones/MILESTONES.md', { location: 'milestone-root' }))).toBe(false);
  });

  it('reads the template entry: heading, labelled fields, lists and wrapped bullets', () => {
    const [entry] = entriesOf(
      [
        '# Project Milestones: Demo',
        '',
        '## v1.1 Security & Polish (Shipped: 2025-12-10)',
        '',
        '**Delivered:** Security hardening with Keychain integration',
        '',
        '**Phases completed:** 5-6 (3 plans total)',
        '',
        '**Key accomplishments:**',
        '- Migrated API key storage',
        '- Fixed memory leak in the',
        '  auto-refresh timer',
        '',
        '**Stats:**',
        '- 23 files modified',
        '- 8 days from v1.0 to v1.1',
        '',
        '**Git range:** `feat(05-01)` → `feat(06-02)`',
        '',
        "**What's next:** v2.0 SwiftUI redesign",
        '',
        '---',
      ].join('\n'),
    );
    expect(entry).toEqual({
      version: 'v1.1',
      name: 'Security & Polish',
      shipped: '2025-12-10',
      status: null,
      delivered: 'Security hardening with Keychain integration',
      phases: '5-6 (3 plans total)',
      accomplishments: ['Migrated API key storage', 'Fixed memory leak in the auto-refresh timer'],
      stats: { label: 'Stats', text: '', items: ['23 files modified', '8 days from v1.0 to v1.1'] },
      gitRange: '`feat(05-01)` → `feat(06-02)`',
      whatsNext: 'v2.0 SwiftUI redesign',
      extra: [],
    });
  });

  it('joins wrapped prose, keeps unknown labels in order, and reads an in-progress heading', () => {
    const entries = entriesOf(
      [
        '## v2.0 Next (In Progress)',
        '',
        '**Delivering:** Still underway.',
        '',
        '## v1.0 MVP (Shipped: 2026-09-10)',
        '',
        '**Phases completed:** 4 phases, 30 plans',
        '',
        '**Delivered:** A dashboard that renders',
        'any planning tree.',
        '',
        '**Stats:** 309 commits; 590 tests.',
        '',
        '**Closeout:** override accepted.',
        '',
        '**Archive:** `milestones/v1.0-ROADMAP.md`',
      ].join('\n'),
    );
    expect(entries.map((entry) => [entry.version, entry.shipped, entry.status])).toEqual([
      ['v2.0', null, 'In Progress'],
      ['v1.0', '2026-09-10', null],
    ]);
    expect(entries[0].delivered).toBe('Still underway.');
    expect(entries[1]).toMatchObject({
      delivered: 'A dashboard that renders any planning tree.',
      phases: '4 phases, 30 plans',
      stats: { text: '309 commits; 590 tests.', items: [] },
      accomplishments: [],
    });
    expect(entries[1].extra.map((field) => field.label)).toEqual(['Closeout', 'Archive']);
  });

  it('degrades to no entries, never a throw, on a file with no version headings', () => {
    expect(entriesOf('# Milestones\n\nNothing shipped yet.\n')).toEqual([]);
    expect(entriesOf('')).toEqual([]);
    expect(entriesOf('## Notes\n\n**Delivered:** orphan field\n')).toEqual([]);
  });
});

describe('RetrospectiveHandler', () => {
  const path = '.planning/RETROSPECTIVE.md';
  const entriesOf = (content: string): RetrospectiveEntry[] =>
    RetrospectiveHandler.parse(raw(path, content), ref(path)).structured?.entries as RetrospectiveEntry[];

  it('claims only the root RETROSPECTIVE.md', () => {
    expect(HANDLERS.find((h) => h.match(ref(path)))).toBe(RetrospectiveHandler);
    expect(
      RetrospectiveHandler.match(ref('.planning/milestones/RETROSPECTIVE.md', { location: 'milestone-root' })),
    ).toBe(false);
  });

  it('lifts the four sections per milestone: bold leads, wrapped lines, numbered lessons', () => {
    const entries = entriesOf(
      [
        '# Project Retrospective',
        '',
        '## Milestone: v1.0 — MVP',
        '',
        '### What Was Built',
        '- A read layer.',
        '',
        '### What Worked',
        '- **Data before pixels.** Phase 1 shipped no UI',
        '  and proved the snapshot first.',
        '- **Tracer-first waves.** Every phase opened with a slice.',
        '',
        '### What Was Inefficient',
        '- **Phase 02 ran to 16 plans** (02-06 → 02-17). Found at gates.',
        '',
        '### Patterns Established',
        '- Sanitize immediately after `rehype-raw`.',
        '',
        '### Key Lessons',
        '1. Run code review before phase verification.',
        '2. Batch documentation reconciliation *before* the final pass,',
        '   not after.',
        '',
        '### Cost Observations',
        '- Sessions: not tracked',
        '',
        '---',
        '',
        '## Milestone: v1.1 — Legible Documents',
        '',
        '### What Worked',
        '- **Survey first.** 425 files surveyed.',
        '',
        '## Cross-Milestone Trends',
        '',
        '### Key Lessons',
        '1. Not a milestone.',
      ].join('\n'),
    );

    expect(entries.map((entry) => [entry.version, entry.name, entry.heading])).toEqual([
      ['v1.0', 'MVP', 'Milestone: v1.0 — MVP'],
      ['v1.1', 'Legible Documents', 'Milestone: v1.1 — Legible Documents'],
    ]);
    const [v10, v11] = entries;
    expect(v10.sections.worked).toEqual([
      { lead: 'Data before pixels.', text: 'Phase 1 shipped no UI and proved the snapshot first.' },
      { lead: 'Tracer-first waves.', text: 'Every phase opened with a slice.' },
    ]);
    expect(v10.sections.inefficient).toEqual([
      { lead: 'Phase 02 ran to 16 plans', text: '(02-06 → 02-17). Found at gates.' },
    ]);
    expect(v10.sections.patterns).toEqual([{ lead: null, text: 'Sanitize immediately after `rehype-raw`.' }]);
    expect(v10.sections.lessons).toEqual([
      { lead: null, text: 'Run code review before phase verification.' },
      { lead: null, text: 'Batch documentation reconciliation *before* the final pass, not after.' },
    ]);
    expect(v11.sections).toEqual({
      worked: [{ lead: 'Survey first.', text: '425 files surveyed.' }],
      inefficient: [],
      patterns: [],
      lessons: [],
    });
  });

  it('reads a heading without the Milestone: prefix and returns no entries for a file without any', () => {
    expect(entriesOf('## v2.0 Next\n\n### What Worked\n- Fine.\n')[0]).toMatchObject({
      version: 'v2.0',
      name: 'Next',
      sections: { worked: [{ lead: null, text: 'Fine.' }] },
    });
    expect(entriesOf('# Retrospective\n\nNothing yet.\n')).toEqual([]);
  });
});

describe('HANDLERS registry', () => {
  it('matches a ref no typed handler recognizes with the unconditional GenericMarkdownHandler, registered last', () => {
    expect(HANDLERS[HANDLERS.length - 1]).toBe(GenericMarkdownHandler);
    const anyRef = ref('.planning/spikes/idea.md', { location: 'other' });
    expect(HANDLERS[HANDLERS.length - 1].match(anyRef)).toBe(true);
  });

  it('dispatch is unaffected by frontmatter presence or absence (DATA-02)', () => {
    const planRef = ref('.planning/phases/01-x/01-01-PLAN.md', { location: 'phase', kind: 'plan' });
    const withFrontmatter = HANDLERS.find((h) => h.match(planRef));
    // Same ref, frontmatter presence is a content property never consulted by match().
    const stillWithFrontmatter = HANDLERS.find((h) => h.match(planRef));
    expect(withFrontmatter).toBe(stillWithFrontmatter);
    expect(withFrontmatter).toBe(PlanHandler);

    const contextRef = ref('.planning/phases/01-x/01-CONTEXT.md', {
      location: 'phase',
      kind: 'context',
    });
    const contextMatch = HANDLERS.find((h) => h.match(contextRef));
    expect(contextMatch).toBe(ContextHandler);
  });

  it('parses a batch of one tab-broken frontmatter file and three healthy files with exactly one warning and three fully-parsed results', async () => {
    const files: Record<string, string> = {
      '.planning/STATE.md':
        '---\ngsd_state_version: "1.0"\nstatus: planning\n---\n\n# Project State\n',
      '.planning/PROJECT.md': '# Demo\n\n## What This Is\ntext\n',
      '.planning/REQUIREMENTS.md': '# Requirements: Demo\n',
      '.planning/phases/01-x/01-01-PLAN.md': '---\nfoo: "unterminated\n---\n\nbody\n',
    };
    const fs = new InMemoryPlanningFilesystem(files);
    const warnings = new WarningCollector();
    const refs: ArtifactRef[] = [
      ref('.planning/STATE.md', { kind: 'state' }),
      ref('.planning/PROJECT.md', { kind: 'project' }),
      ref('.planning/REQUIREMENTS.md', { kind: 'requirements' }),
      ref('.planning/phases/01-x/01-01-PLAN.md', { location: 'phase', kind: 'plan' }),
    ];
    const results = await Promise.all(refs.map((r) => parseWithRegistry(fs, r, warnings)));
    expect(warnings.all()).toHaveLength(1);
    expect(warnings.all()[0].stage).toBe('frontmatter');
    const fullyParsed = results.filter((r) => r.warnings.length === 0);
    expect(fullyParsed).toHaveLength(3);
    // The broken file still retains its full body rather than being dropped.
    const brokenResult = results.find((r) => r.ref.path === '.planning/phases/01-x/01-01-PLAN.md');
    expect(brokenResult?.body.length).toBeGreaterThan(0);
  });

  it('retains two artifacts deriving the same artifact token as distinct entries keyed by path, never merged', async () => {
    const fs = new InMemoryPlanningFilesystem({
      '.planning/phases/01-x/01-CONTEXT.md': '<domain>a</domain>',
    });
    const warnings = new WarningCollector();
    // Two refs deliberately sharing the same derived kind (as two ad-hoc-but-identically-keyed
    // artifacts would) but different paths — the pipeline must key by path, never by kind.
    const refA = ref('.planning/phases/01-x/01-CONTEXT.md', { location: 'phase', kind: 'context' });
    const refB = ref('.planning/phases/01-x/01-CONTEXT-DUPLICATE.md', {
      location: 'phase',
      kind: 'context',
    });
    const resultA = await parseWithRegistry(fs, refA, warnings);
    const resultB = await parseWithRegistry(
      new InMemoryPlanningFilesystem({
        '.planning/phases/01-x/01-CONTEXT-DUPLICATE.md': '<domain>b</domain>',
      }),
      refB,
      warnings,
    );
    const byPath: Record<string, unknown> = {};
    for (const r of [resultA, resultB]) byPath[r.ref.path] = r;
    expect(Object.keys(byPath)).toHaveLength(2);
    expect(byPath['.planning/phases/01-x/01-CONTEXT.md']).toBeDefined();
    expect(byPath['.planning/phases/01-x/01-CONTEXT-DUPLICATE.md']).toBeDefined();
  });
});
