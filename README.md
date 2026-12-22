<p align="center">
  <img src="docs/assets/hero.png" width="720" alt="Tally, the Projeckt MisManagement App Goblin" />
</p>

# Projeckt MisManagement

**Because pulling out halfway isn't a project strategy.**

Burrow PM adds a queue to the native Task Board. Pick existing cards, approve their order, and have a project lead coordinate work in a group room. The board remains the source of truth for cards and assignments.

## Install

1. Use the corresponding [Burrow Public release](https://github.com/GoblinKing-Burrow/Burrow/releases) or a compatible newer version. Older hosts without project activity callbacks cannot activate PM.
2. In **Settings → Mods → Mod sources**, add `https://github.com/GoblinKing-Burrow/Burrow-PM.git`. Leave credentials blank and refresh sources.
3. Open **Installed mods**, select **Projeckt MisManagement** (`burrow-pm`), choose **Install**, then **Enable**. No private repository, npm install or administrative bridge is needed.
4. Check that **Settings → Projeckt MisManagement** opens and **PM** appears in **Tasks**. If PM is missing, check the source and loaded Mod status and follow any restart notice.

## Start a queue

In PM settings, choose a project, lead, room, workers, working hours and timezone. Save the configuration. Select existing cards on **Tasks → Board**, open **PM**, and review their order. Approving a queue can start work during working hours; leave it in draft until ready. Pausing prevents new dispatches, not work already running.

**All Projects** is a separate queue across existing projects. Reports have their own schedules under **Reporting**. The [PM skill](server/burrow-pm/SKILL.md) ships with the Mod; agents can read it through `pm_project` with operation `guide`. See the [server contract](docs/SERVER-CONTRACT.md) for details.
