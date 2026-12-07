import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { InMemoryPlanningFilesystem } from '../../src/planning-fs/in-memory-fs.ts';
import { LocalFsPlanningFilesystem } from '../../src/planning-fs/local-fs.ts';
import { PlanningRepository } from '../../src/planning-repo/snapshot.ts';
import { projectPlanCheckpoints, segmentPlanBody } from '../../src/rendering/plan-segments.ts';
import { buildRoadmapViewModel } from '../../src/presentation/roadmap.ts';
import { buildTraceabilityViewModel } from '../../src/presentation/traceability.ts';
import { toProjectPresentation } from '../../src/server/project-presentation.ts';
import type { ProjectSnapshot } from '../../src/planning-repo/types.ts';

const ROOT = '/project';

async function presentationOf(files: Record<string, string>, readAt = '2026-08-27T01:02:03.000Z') {
  const repository = new PlanningRepository(new InMemoryPlanningFilesystem(files), ROOT);
  const snapshot = await repository.load();
  return toProjectPresentation({ ...snapshot, readAt });
}

const state = (blockerSection: string) => `---
milestone: v2.0
current_phase: "01"
current_phase_name: 現在地 🧭
status: custom-future-status
progress:
  total_phases: 3
  completed_phases: 1
  total_plans: 7
  completed_plans: 2
  percent: 28.5714285714
---

# Project State

## Accumulated Context

### Decisions

- Keep this out of blockers.

${blockerSection}
`;

const plan = (tasks: string, dependsOn = '[]') => `---
phase: "01"
plan: "01"
depends_on: ${dependsOn}
---

<objective>Projection test</objective>

<tasks>
${tasks}
</tasks>
`;

describe('structured STATE and PLAN projection', () => {
  it('projects only the authored Blockers or Blockers/Concerns subsection', async () => {
    const presentation = await presentationOf({
      '.planning/STATE.md': state(`### Blockers/Concerns

- Waiting for exact approval
- Dependency is unavailable`),
      '.planning/phases/01-live/01-01-PLAN.md': plan(''),
    });

    expect(presentation.state?.blockersConcerns).toEqual({
      heading: 'Blockers/Concerns',
      body: '- Waiting for exact approval\n- Dependency is unavailable',
    });
    expect(presentation.blockers.map((blocker) => blocker.text)).toEqual([
      'Waiting for exact approval',
      'Dependency is unavailable',
    ]);
    expect(presentation.blockers.some((blocker) => blocker.text.includes('Decisions'))).toBe(false);
  });

  it('projects the Decisions subsection bullets, never its prose or the blockers', async () => {
    const presentation = await presentationOf({
      '.planning/STATE.md': state(`### Blockers/Concerns

- Waiting for exact approval`).replace(
        '### Decisions\n',
        '### Decisions\n\nDecisions are logged in PROJECT.md.\n',
      ),
      '.planning/phases/01-live/01-01-PLAN.md': plan(''),
    });

    expect(presentation.state?.decisions?.heading).toBe('Decisions');
    expect(presentation.decisions.map((decision) => decision.text)).toEqual([
      'Keep this out of blockers.',
    ]);
  });

  it('joins a wrapped or nested bullet into one entry', async () => {
    const presentation = await presentationOf({
      '.planning/STATE.md': state(`### Blockers/Concerns

- **Phase 2 is externally gated.** The client owns
  the staging environment.
  - Needs an ops window.
- Second blocker`),
      '.planning/phases/01-live/01-01-PLAN.md': plan(''),
    });

    expect(presentation.blockers.map((blocker) => blocker.text)).toEqual([
      '**Phase 2 is externally gated.** The client owns the staging environment. Needs an ops window.',
      'Second blocker',
    ]);
  });

  it('returns normalized checkpoint syntax and degrades malformed wrappers locally', () => {
    const body = `<tasks>
<task type="checkpoint:human-verify" gate="blocking-human">
  <name>承認 / Approval</name>
  <what-built>One slice</what-built>
</task>

<task type="auto"><name>ordinary</name></task>

<task type="checkpoint:decision" gate="blocking">
  <name>Unclosed decision

<task type="checkpoint:human-action" gate="blocking-human">
  <name>Still parsed after damage</name>
</task>
</tasks>`;

    const segments = segmentPlanBody(body);
    const checkpoints = projectPlanCheckpoints(body);

    expect(segments.some((segment) => segment.malformed && segment.warning)).toBe(true);
    expect(checkpoints).toEqual([
      expect.objectContaining({
        name: '承認 / Approval',
        type: 'checkpoint:human-verify',
        gate: 'blocking-human',
      }),
      expect.objectContaining({
        name: 'Still parsed after damage',
        type: 'checkpoint:human-action',
        gate: 'blocking-human',
      }),
    ]);
  });

  it('marks only an explicitly linked passing checkpoint record as passed', async () => {
    const presentation = await presentationOf({
      '.planning/STATE.md': state('### Blockers\n\nNone'),
      '.planning/phases/01-live/01-01-PLAN.md':
        plan(`<task type="checkpoint:human-verify" gate="blocking-human">
  <name>Matching approval</name>
</task>
<task type="checkpoint:human-verify" gate="blocking-human">
  <name>Unrelated approval</name>
</task>`),
      '.planning/phases/01-live/01-VERIFICATION.md': `---
checkpoint_results:
  - plan: 01-01
    checkpoint: Matching approval
    status: pass
    evidence_key: verification:matching
  - plan: 01-01
    checkpoint: Different checkpoint
    status: pass
    evidence_key: verification:unrelated
---
# Verification
`,
      '.planning/phases/01-live/01-UAT.md': `---
checkpoint_results:
  - plan: 99-99
    checkpoint: Unrelated approval
    status: passed
---
# UAT
`,
    });

    expect(presentation.checkpoints).toEqual([
      expect.objectContaining({
        planId: '01-01',
        name: 'Matching approval',
        status: 'passed',
        evidenceKey: 'verification:matching',
      }),
      expect.objectContaining({
        planId: '01-01',
        name: 'Unrelated approval',
        status: 'pending',
        evidenceKey: null,
      }),
    ]);
  });

  it('retains exact coverage-wait identity and ignores unrelated passing evidence', async () => {
    const presentation = await presentationOf({
      '.planning/STATE.md': state('### Blockers/Concerns\n\n- None'),
      '.planning/phases/01-live/01-01-PLAN.md': plan(''),
      '.planning/phases/01-live/01-01-SUMMARY.md': `---
phase: "01"
plan: "01"
coverage:
  - id: D1
    description: Needs visual judgment
    verification: []
    human_judgment: true
  - id: D2
    description: Automated
    verification:
      - kind: unit
        ref: test
        status: pass
    human_judgment: false
---
# Summary
`,
      '.planning/phases/01-live/01-UAT.md': `---
coverage_results:
  - plan: 01-01
    coverage: OTHER
    status: pass
---
# UAT
`,
    });

    expect(presentation.coverageWaits).toEqual([
      expect.objectContaining({
        planId: '01-01',
        coverageId: 'D1',
        description: 'Needs visual judgment',
        status: 'pending',
        evidenceKey: null,
      }),
    ]);
  });

  it('projects resolved graph references to distinct canonical keys or null', async () => {
    const presentation = await presentationOf({
      '.planning/STATE.md': state('### Blockers\n\nNone'),
      '.planning/REQUIREMENTS.md': `# Requirements\n\n## v1 Requirements\n### Core\n- [ ] **KEY-01**: Keyed\n`,
      '.planning/ROADMAP.md': `# Roadmap\n\n### Phase 1: Live\n**Goal**: Ship\n\nPlans:\n- [x] 01-01: Done\n- [ ] 01-02: Pending\n`,
      '.planning/phases/01-live/01-01-PLAN.md': plan('', '["01-99"]'),
      '.planning/milestones/v1.0-phases/01-live/01-01-PLAN.md': plan(''),
    });

    const active = presentation.milestones.find((milestone) => !milestone.archived)?.phases[0];
    const archived = presentation.milestones.find((milestone) => milestone.archived)?.phases[0];
    expect(active?.identity.number).toBe(archived?.identity.number);
    expect(active?.key).not.toBe(archived?.key);
    expect(active?.plans[0].key).not.toBe(archived?.plans[0].key);
    expect(active?.plans[0].dependsOn).toEqual([{ raw: '01-99', targetPlanKey: null }]);
    expect(active?.formalPlanProgress).toEqual({
      completed: 1,
      total: 2,
      sourcePath: '.planning/ROADMAP.md',
    });
  });

  it('sources archived plan descriptions and formalPlanProgress from the per-milestone file when the root checklist line is compacted and unparseable (0YP-03)', async () => {
    const rootRoadmap = `# Roadmap\n\n<details>\n<summary>✅ v1.0 MVP (Phases 1) - SHIPPED</summary>\n\n### Phase 1: Bootstrap\n**Goal**: Ship it\n\nPlans:\n- [x] v1.0 Phase 1: Bootstrap (4/4 plans) — completed 2025-11-01\n\n</details>\n`;
    const perMilestoneRoadmap = `### Phase 1: Bootstrap\n**Goal**: Ship it\n\nPlans:\n- [x] 01-01-PLAN.md — Bootstrap scaffolding\n`;
    const presentation = await presentationOf({
      '.planning/ROADMAP.md': rootRoadmap,
      '.planning/milestones/v1.0-ROADMAP.md': perMilestoneRoadmap,
      '.planning/milestones/v1.0-phases/01-bootstrap/01-01-PLAN.md': plan(''),
    });
    const archived = presentation.milestones.find((m) => m.archived)?.phases[0];
    expect(archived?.plans[0].description).toBe('Bootstrap scaffolding');
    expect(archived?.formalPlanProgress).toEqual({
      completed: 1,
      total: 1,
      sourcePath: '.planning/milestones/v1.0-ROADMAP.md',
    });
  });

  it('falls back to the root file when only it supplies plan entries and the per-milestone file has none (0YP-03)', async () => {
    const rootRoadmap = `# Roadmap\n\n<details>\n<summary>✅ v1.0 MVP (Phases 1) - SHIPPED</summary>\n\n### Phase 1: Bootstrap\n**Goal**: Ship it\n\nPlans:\n- [x] 01-01: Schema\n\n</details>\n`;
    const perMilestoneRoadmap = `### Phase 1: Bootstrap\n**Goal**: Ship it\n`;
    const presentation = await presentationOf({
      '.planning/ROADMAP.md': rootRoadmap,
      '.planning/milestones/v1.0-ROADMAP.md': perMilestoneRoadmap,
      '.planning/milestones/v1.0-phases/01-bootstrap/01-01-PLAN.md': plan(''),
    });
    const archived = presentation.milestones.find((m) => m.archived)?.phases[0];
    expect(archived?.plans[0].description).toBe('Schema');
    expect(archived?.formalPlanProgress).toEqual({
      completed: 1,
      total: 1,
      sourcePath: '.planning/ROADMAP.md',
    });
  });

  it('leaves descriptions and formalPlanProgress null when neither source supplies plan entries (0YP-03)', async () => {
    const rootRoadmap = `# Roadmap\n\n<details>\n<summary>✅ v1.0 MVP (Phases 1) - SHIPPED</summary>\n\n### Phase 1: Bootstrap\n**Goal**: Ship it\n\n</details>\n`;
    const perMilestoneRoadmap = `### Phase 1: Bootstrap\n**Goal**: Ship it\n`;
    const presentation = await presentationOf({
      '.planning/ROADMAP.md': rootRoadmap,
      '.planning/milestones/v1.0-ROADMAP.md': perMilestoneRoadmap,
      '.planning/milestones/v1.0-phases/01-bootstrap/01-01-PLAN.md': plan(''),
    });
    const archived = presentation.milestones.find((m) => m.archived)?.phases[0];
    expect(archived?.plans[0].description).toBeNull();
    expect(archived?.formalPlanProgress).toBeNull();
  });

  it('resolves a live phase only against the root file, even when a per-milestone file exists for another version sharing the phase number (0YP-03)', async () => {
    const rootRoadmap = `# Roadmap\n\n### Phase 1: Current\n**Goal**: Ship it\n\nPlans:\n- [x] 01-01: Live description\n`;
    const perMilestoneRoadmap = `### Phase 1: Bootstrap\n**Goal**: Old goal\n\nPlans:\n- [x] 01-01-PLAN.md — Should never surface on the live phase\n`;
    const presentation = await presentationOf({
      '.planning/STATE.md': state('### Blockers\n\nNone'),
      '.planning/ROADMAP.md': rootRoadmap,
      '.planning/milestones/v1.0-ROADMAP.md': perMilestoneRoadmap,
      '.planning/phases/01-current/01-01-PLAN.md': plan(''),
    });
    const live = presentation.milestones.find((m) => !m.archived)?.phases[0];
    expect(live?.plans[0].description).toBe('Live description');
    expect(live?.formalPlanProgress?.sourcePath).toBe('.planning/ROADMAP.md');
  });

  it('presents without throwing when the root .planning/ROADMAP.md is absent entirely (0YP-03)', async () => {
    const presentation = await presentationOf({
      '.planning/milestones/v1.0-phases/01-bootstrap/01-01-PLAN.md': plan(''),
    });
    const archived = presentation.milestones.find((m) => m.archived)?.phases[0];
    expect(archived?.formalPlanProgress).toBeNull();
    expect(archived?.plans[0].description).toBeNull();
  });

  it('is cycle-free, retains readAt, and serializes the dense graph without cycle markers', async () => {
    const root = resolve('fixtures/dense');
    const repository = new PlanningRepository(new LocalFsPlanningFilesystem(root), root);
    const snapshot = await repository.load();
    const presentation = toProjectPresentation(snapshot);

    const json = JSON.stringify(presentation);
    expect(presentation.readAt).toBe(snapshot.readAt);
    expect(json).not.toContain('$circularRef');
    expect(JSON.parse(json)).toEqual(presentation);
    expect(presentation.exclusions).toBe(snapshot.exclusions);
    // estimation-calibration.json is GSD bookkeeping (D-11): one exclusion, sorted ahead of research/.cache.
    expect(presentation.exclusions).toEqual([
      expect.objectContaining({ path: '.planning/estimation-calibration.json' }),
      expect.objectContaining({ path: '.planning/research/.cache' }),
    ]);
    expect(
      presentation.milestones
        .find((milestone) => !milestone.archived)
        ?.phases.map((phase) => phase.formalPlanProgress),
    ).toEqual([
      { completed: 0, total: 2, sourcePath: '.planning/ROADMAP.md' },
      { completed: 0, total: 1, sourcePath: '.planning/ROADMAP.md' },
    ]);
  });

  it('carries Artifact.bodyLength through to ArtifactDto.bodyLength unchanged (Phase 4, D-12)', async () => {
    const root = resolve('fixtures/dense');
    const repository = new PlanningRepository(new LocalFsPlanningFilesystem(root), root);
    const snapshot = await repository.load();
    const presentation = toProjectPresentation(snapshot);

    for (const artifact of presentation.artifacts) {
      expect(typeof artifact.bodyLength).toBe('number');
    }
    const tabBrokenPlan = presentation.artifacts.find(
      (artifact) => artifact.path === '.planning/phases/02-transport-layer/02-01-PLAN.md',
    );
    // The tab-broken plan's frontmatter-stage warning leaves its body intact — bodyLength must be
    // the deterministic non-zero survived-body signal, not derived from the warning's own prose.
    expect(tabBrokenPlan?.bodyLength).toBeGreaterThan(0);
  });

  it('carries exclusions through the empty-presentation path when snapshot.project is null', () => {
    const snapshot: ProjectSnapshot = {
      loadStatus: { status: 'path-not-found', pathChecked: '/nope', rawPath: '/nope', message: 'nope' },
      readAt: '2026-09-02T00:00:00.000Z',
      rootPath: '/nope',
      project: null,
      warnings: [],
      exclusions: [{ path: '.planning/research/.cache', reason: 'Matches the research/.cache/ exclusion rule' }],
    };

    const presentation = toProjectPresentation(snapshot);

    expect(presentation.exclusions).toEqual(snapshot.exclusions);
    expect(presentation.artifacts).toEqual([]);
  });

  it('keeps complete false and preserves blocking-human checkpoints when plan summary has status awaiting-checkpoint', async () => {
    const presentation = await presentationOf({
      '.planning/STATE.md': state('### Blockers\n\nNone'),
      '.planning/phases/01-live/01-01-PLAN.md': plan(
        `<task type="checkpoint:human-verify" gate="blocking-human">
  <name>ZIP64 native verification</name>
</task>`,
      ),
      '.planning/phases/01-live/01-01-SUMMARY.md': `---
phase: "01"
plan: "01"
status: awaiting-checkpoint
---
# Summary
`,
      '.planning/phases/01-live/01-02-PLAN.md': plan('', '["01-01"]'),
      '.planning/phases/01-live/01-02-SUMMARY.md': `---
phase: "01"
plan: "02"
status: complete
---
# Summary
`,
    });

    const activePhase = presentation.milestones[0].phases[0];
    const plan01 = activePhase.plans.find((p) => p.id === '01-01');
    const plan02 = activePhase.plans.find((p) => p.id === '01-02');

    expect(plan01?.complete).toBe(false);
    expect(plan01?.summary?.frontmatter.status).toBe('awaiting-checkpoint');
    expect(plan02?.complete).toBe(true);

    expect(presentation.checkpoints).toEqual([
      expect.objectContaining({
        planId: '01-01',
        name: 'ZIP64 native verification',
        gate: 'blocking-human',
        status: 'pending',
      }),
    ]);
  });
});

describe('bare-major milestone versions (v1, v2)', () => {
  const requirements = `# Requirements Archive: v1

## v1 Requirements

### Core

- [x] **CORE-01**: The engine starts.
`;

  async function bareMajorPresentation() {
    return presentationOf({
      '.planning/STATE.md': '---\nmilestone: v3\n---\n\n# Project State\n',
      '.planning/ROADMAP.md': `# Roadmap

<details>
<summary>✅ v1 Engine (Phases 1-1): SHIPPED 2026-11-22</summary>

### Phase 1: Bootstrap
**Goal**: Start

</details>

<details>
<summary>✅ v2 Service (Phases 2-2): SHIPPED 2026-12-05</summary>

### Phase 2: Service
**Goal**: Serve

</details>

### Phase 3: Live
**Goal**: Next
`,
      '.planning/phases/03-live/03-CONTEXT.md': '<domain>x</domain>',
      '.planning/milestones/v1-phases/01-bootstrap/01-CONTEXT.md': '<domain>x</domain>',
      '.planning/milestones/v2-phases/02-service/02-CONTEXT.md': '<domain>x</domain>',
      '.planning/milestones/v1-ROADMAP.md': '# Roadmap v1\n',
      '.planning/milestones/v1-REQUIREMENTS.md': requirements,
    });
  }

  it('lists the archived milestones in the roadmap history, each with phases', async () => {
    const view = buildRoadmapViewModel(await bareMajorPresentation());
    expect(view.history.map((m) => m.version)).toEqual(['v1', 'v2']);
    for (const milestone of view.history) expect(milestone.phases.length).toBeGreaterThan(0);
  });

  it('lists the archived requirements of a bare-major milestone', async () => {
    const view = buildTraceabilityViewModel(await bareMajorPresentation());
    expect(view.archivedMilestones.map((m) => m.version)).toEqual(['v1']);
  });
});
