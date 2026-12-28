// SPDX-License-Identifier: GPL-2.0-or-later
// Scripted goal-coach agent. Produces realistic replies that follow the goal-coach
// prompt.md protocol: proposing -> ask_why -> committed, with strict-JSON fenced
// goal-coach-proposal / goal-coach-state / goal-coach-commit blocks at the end.
export class CoachChatScript {
  constructor() {
    this.turnsByThread = new Map();
  }

  block(kind, obj) {
    return `\n\n\`\`\`goal-coach-${ kind }\n${ JSON.stringify(obj) }\n\`\`\``;
  }

  morningProposal() {
    return {
      mode:      'morning',
      actions:   [{ title: 'Write the first 200 words of the sample outline', trigger: 'When I sit down at 9:00 AM, I open the outline doc', doneCheck: 'Outline doc has 200+ words by 5 PM' }],
      cut:       'Checking the sample inbox before noon',
      premortem: 'If I catch myself reorganizing tabs, then I will do 5 minutes of Step 1',
      avoidList: ['Checking the sample inbox before noon'],
    };
  }

  eveningProposal() {
    return {
      mode:       'evening',
      trapToKill: 'If I hear myself say "after one more video", then I close the laptop and start the first move',
      firstMove:  { title: 'Open the sample outline and write one heading', trigger: 'When I finish breakfast, I will open the outline', doneCheck: 'One new heading exists by 9:30 AM' },
    };
  }

  replyFor({ threadKey, context }) {
    const turn = (this.turnsByThread.get(threadKey) ?? 0) + 1;
    const mode = context?.mode === 'evening' || threadKey.startsWith('evening') ? 'evening' : 'morning';

    this.turnsByThread.set(threadKey, turn);

    if (turn === 1) {
      const proposal = mode === 'morning' ? this.morningProposal() : this.eveningProposal();
      const ask = mode === 'morning'
        ? 'Look at those exact moves and guardrails. Are you committing to doing them today—yes or no?'
        : 'Will you lock that in for tomorrow morning right now—yes or no?';

      return `Here is the plan built from your own answers. Small start, binary proof.\n\n${ ask }`
        + this.block('proposal', proposal)
        + this.block('state', { phase: 'proposing', needsCommitment: true, stoppedByUser: false });
    }

    if (turn === 2) {
      return 'Good. Now say it in your own words so you hear yourself commit: why do YOU want to take these exact actions?'
        + this.block('state', { phase: 'ask_why', needsCommitment: false, stoppedByUser: false });
    }

    const base = mode === 'morning' ? this.morningProposal() : this.eveningProposal();
    const commit = mode === 'morning'
      ? { ...base, feelGoodWin: 'Outline started before lunch', why: 'Because finishing this moves the sample goal forward' }
      : { ...base, feelGoodWin: 'First move done before 9:30', why: 'Because I refuse to repeat the same excuse', excuses: [{ category: 'comfort', text: 'One more video' }] };

    return 'Locked in. That is a plan you can actually start.'
      + this.block('state', { phase: 'committed', needsCommitment: false, stoppedByUser: false })
      + this.block('commit', commit);
  }
}
