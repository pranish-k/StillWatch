import type { ReportSandbox, ReportSandboxRun } from '@stillwatch/schema';
import { absoluteTime } from '../../lib/format';
import { MarkedText } from '../../ui/MarkedText';
import { Command } from '../../ui/misc';

/** The target of links from findings to the runs they come from. */
export const SANDBOX_SECTION_ID = 'sandbox';

function RunTags({ run }: { run: ReportSandboxRun }) {
  return (
    <span className="row-end sandbox-tags">
      {run.sent.length > 0 ? <span className="tag tag-bad">Sent credentials</span> : null}
      {run.incomplete !== null ? <span className="tag tag-warn">Incomplete</span> : null}
      {run.state === 'changed' ? <span className="tag tag-warn">File changed</span> : null}
    </span>
  );
}

function Run({ run }: { run: ReportSandboxRun }) {
  return (
    <li className="row row-stack sandbox-row">
      <span className="tag">{run.kindLabel}</span>
      <div className="row-body">
        <span className="mono truncate" title={run.path}>
          <MarkedText text={run.display} />
        </span>
        <span className="row-detail">
          Ran {(run.durationMs / 1000).toFixed(1)} s on{' '}
          <time dateTime={new Date(run.at).toISOString()}>{absoluteTime(run.at)}</time>
        </span>
        {run.incomplete !== null ? (
          <p className="sandbox-warning">
            <MarkedText text={run.incomplete.text} />
          </p>
        ) : null}
        {run.notes.map((note) => (
          <p key={note} className="sandbox-warning">
            <MarkedText text={note} />
          </p>
        ))}
        {run.lines.length > 0 ? (
          <ul className="sandbox-lines">
            {run.lines.map((line, i) => (
              <li key={i} className={line.notable ? 'sandbox-notable' : undefined}>
                <MarkedText text={line.text} />
              </li>
            ))}
            {run.more > 0 ? <li>and {run.more.toLocaleString()} more</li> : null}
          </ul>
        ) : null}
        {run.note !== null ? <p className="sandbox-note">{run.note}</p> : null}
      </div>
      <RunTags run={run} />
    </li>
  );
}

/**
 * What the items this session left behind did in the sandbox. The dashboard
 * never starts one: it shows the command, for the user to run.
 */
export function SandboxRuns({ sandbox }: { sandbox: ReportSandbox }) {
  const { command, summary, runs } = sandbox;
  return (
    <>
      <p className="sandbox-summary">{summary}</p>
      {runs.length > 0 ? (
        <ul className="row-list">
          {runs.map((run) => (
            <Run key={run.id} run={run} />
          ))}
        </ul>
      ) : null}
      <div className="sandbox-command">
        {runs.length > 0 ? <span className="muted">Run again</span> : null}
        <Command text={command} />
      </div>
    </>
  );
}
