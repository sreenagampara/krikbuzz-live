export type TeamRoster = {
  players: readonly string[];
  bowlers: readonly string[];
};

export const DEMO_TEAM_A_ROSTER: TeamRoster = {
  players: [
    'Rohit Sharma',
    'Yashasvi Jaiswal',
    'Virat Kohli',
    'Suryakumar Yadav',
    'Rishabh Pant',
    'Hardik Pandya',
    'Ravindra Jadeja',
    'Axar Patel',
    'Kuldeep Yadav',
    'Jasprit Bumrah',
    'Arshdeep Singh',
  ],
  bowlers: [
    'Jasprit Bumrah',
    'Arshdeep Singh',
    'Hardik Pandya',
    'Ravindra Jadeja',
    'Axar Patel',
    'Kuldeep Yadav',
  ],
};

export const DEMO_TEAM_B_ROSTER: TeamRoster = {
  players: [
    'Travis Head',
    'David Warner',
    'Mitchell Marsh',
    'Glenn Maxwell',
    'Marcus Stoinis',
    'Tim David',
    'Matthew Wade',
    'Pat Cummins',
    'Mitchell Starc',
    'Adam Zampa',
    'Josh Hazlewood',
  ],
  bowlers: [
    'Mitchell Starc',
    'Josh Hazlewood',
    'Pat Cummins',
    'Adam Zampa',
    'Glenn Maxwell',
    'Marcus Stoinis',
  ],
};

export function getTeamRoster(teamName: string, fallbackSide: 'A' | 'B'): TeamRoster {
  const normalized = teamName.trim().toLowerCase();
  if (normalized === 'india') {
    return DEMO_TEAM_A_ROSTER;
  }
  if (normalized === 'australia') {
    return DEMO_TEAM_B_ROSTER;
  }
  return fallbackSide === 'A' ? DEMO_TEAM_A_ROSTER : DEMO_TEAM_B_ROSTER;
}

export function getMatchKnownPlayers(teamA: string, teamB: string): string[] {
  const rosterA = getTeamRoster(teamA, 'A');
  const rosterB = getTeamRoster(teamB, 'B');
  return [...new Set([...rosterA.players, ...rosterB.players])];
}
