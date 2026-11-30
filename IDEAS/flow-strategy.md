---
id: flow-strategy
status: reading
dated: 2026-11-29
---

# Reading — flow-strategy games, and the ones whose worlds move

**Status: READING.** This is the research behind
`fjs-prototypes/halofall/PLAN.md` § Prior art (step 0.3) and its open
Questions Q4 (how a match ends), Q5 (reach) and Q6 (sound). It proposes nothing
for the framework and describes no behavior of it. Each claim carries its
source. A claim marked *(summary)* was read from a search-result summary and not
from the page. § Not verified lists what was looked for and not found. Checked
2026-11-29.

**The short answer.** Moving worlds have precedent, and it is recent. Galcon
shipped a mode where planets drift (2009), Auralux: Constellations shipped a
level pack where planets ride orbits (2016), and a 2026 Kaggle contest made
orbiting planets its whole premise. Halofall's orbits are not new. The
combination with standing streams and the halo look is.

---

## Prior art, checked

Verdict key: **confirmed**, **corrected** (what was wrong), **unverifiable**
(no source found).

| Game | Developer, year | What it teaches | PLAN row | Sources |
| --- | --- | --- | --- | --- |
| Galcon | Phil Hassey. A 48-hour Ludum Dare entry in 2006 (theme "swarms"); Galcon Classic late 2006; iPhone July 2008; Galcon Labs Oct 2009; Fusion 11 Feb 2010; Galcon 2 released 6 Feb 2014 after a Dec 2012 Kickstarter | Send a chosen percentage of a world's ships; win by eliminating every rival world (last player alive); many alternate modes, one of which moves the planets | **Confirmed** on developer, 2006 and the percentage send ("Players can select what percentage of the ships to send"). **Unverifiable:** "matches of 2–5 minutes" and "long-lived multiplayer scene" (Galcon 2 has an Elo ranking, which is the nearest evidence) | [Wikipedia: Galcon](https://en.wikipedia.org/wiki/Galcon), [Wikipedia: Galcon 2](https://en.wikipedia.org/wiki/Galcon_2), [Hassey's history page](http://www.galcon.com/classic/history.html) (dates the networked release 2007) |
| Auralux | Edward McNeill, a student side project; original PC release **2011**. War Drum Studios published the mobile ports (iOS 2013, Android 2014 *(summary)*). Auralux: Constellations 2016 (PC 1 Jun, iOS 26 Aug) | Minimalist look; ambient music; a "procedural music system that adapts to the events in the game"; 1.8 million downloads by 2015; Constellations adds level packs that each add one twist (nebulas, supernovae, fog of war, wormholes, gamma rays, orbits) | **Corrected:** "War Drum, 2012" is wrong. The game is McNeill's, 2011; War Drum is the publisher of the ports and of Constellations. **Unverifiable:** "spend your own units to upgrade a node" (no source read describes the upgrade mechanic) and "calm presentation sells a brutal game" (an opinion; the sources show the calm look, not its effect) | [emcneill.com/games](https://emcneill.com/games/), [Game Developer, McNeill, 2015-11-03](https://www.gamedeveloper.com/game-platforms/auralux-constellations), [MobyGames](https://www.mobygames.com/game/102372/auralux/) *(summary)*, [PCGamingWiki](https://www.pcgamingwiki.com/wiki/Auralux:_Constellations) *(summary)*, [Steam page](https://store.steampowered.com/app/444130/Auralux_Constellations/) |
| Eufloria | Omni Systems (Alex May, Rudolf Kremers; music by Brian Grainger, as Milieu). Windows 2009; PS3 2011; iOS 2012; HD 2014 | Seedlings, asteroids, trees; range is set by what you own | **Confirmed** on developer and 2009. **Corrected** on the reason for range: it is not a fixed distance. Each asteroid has a sphere of influence, bigger asteroids reach further, and you can send anywhere inside the empire's combined sphere, using a neutral asteroid as a stepping stone. Small asteroids become choke points | [Wikipedia: Eufloria](https://en.wikipedia.org/wiki/Eufloria), [Eufloria manual (Scribd)](https://www.scribd.com/document/74178568/Eufloria-Manual) *(summary)*, [The Stack](https://www.wurb.com/stack/archives/tag/eufloria) *(summary)*, [Sheppard's Video Game Pie](https://www.vice.com/en_ca/article/7be8ya/sheppard-s-video-game-pie-eufloria) *(summary)* |
| Mushroom Wars | Creat Studios; PS3 on 15 Oct 2009; Zillion Whales ported Windows (2016) and mobile (iOS Jan 2013); sequel Oct 2016. "Inspired by Galcon" | Three building types; towers hurl stones at armies in a radius and hold soldiers; soldiers pay for upgrades | **Confirmed** on 2009 and node types. **Corrected:** the three types are village (makes soldiers), tower (defense) and forge, and the forge raises the attack and defense of all your soldiers, not speed. Campaign goals vary and may carry a time limit | [Wikipedia: Mushroom Wars](https://en.wikipedia.org/wiki/Mushroom_Wars), [Wikipedia: Mushroom Wars 2](https://en.wikipedia.org/wiki/Mushroom_Wars_2) *(summary)* |
| State.io | The row names no developer. Giant Bomb lists AI Games FZ and leaves the date blank | One-finger drag from your territory to theirs | **Unverifiable:** developer, year and the teaching claim. Giant Bomb is the only source found | [Giant Bomb](https://giantbomb.com/wiki/Games/State_io) *(summary)* |
| Planet Wars | The 2010 Google AI Challenge, run by the University of Waterloo Computer Science Club and sponsored by Google; Sept to Dec 2010; 4,600+ entries. Winner Gábor Melis (Lisp). Inspired by Galcon | Two players, ships grow in proportion to planet size, fleets take turns to arrive, **200-turn cap, most ships wins**, no range limit | **Corrected:** it is a contest, not a game; the PLAN's date and name are right. The rules have no randomness, which is inferred from the rule list; no source says "deterministic" outright. The cap and most-ships rule matter to Q4 | [Franck-Dernoncourt/planet-wars README](https://github.com/Franck-Dernoncourt/planet-wars) (200 turns, most ships), [Melis post-mortem](https://quotenil.com/planet-wars-post-mortem.html), [Franz press release](https://franz.com/about/press_room/google_AI_contest.lhtml) *(summary)*, [Bovard's List](https://bovard.dev/articles/google_ai_challenge_2010/) |

**Rows wrong in the PLAN, in one line each:** Auralux year and developer;
Eufloria's reason for range; Mushroom Wars forge effect; Planet Wars is a contest.
**Rows to add:** Galcon's Billiards mode, Auralux's Orbits constellation and the
2026 Kaggle Orbit Wars, below.

---

## Moving nodes

Every game found with nodes that move. "How it played" is only what a source says.

| Game | How the nodes move | How it played | Source |
| --- | --- | --- | --- |
| Galcon Labs / Fusion / Galcon 2, **Billiards** mode (Oct 2009 on) | Planets drift around the map, "not unlike billiard balls"; one review says "swirling orbits" *(summary)*. Planets stay still in every other mode | Reviewers: "you have to deal with planets that drift around the screen"; the planets "are always moving, which makes you consider other tactics every second"; it is "a simple twist that ensures your tapping finger is fast". Hassey named it one of his two favorite modes. Destructoid called the extra modes "a diversion from the best, original mode" *(summary)* | [Gamezebo, Galcon Fusion review](https://www.gamezebo.com/reviews/galcon-fusion-review/), [Linux Gaming News](https://linuxgamingnews.org/2010/02/24/galcon-fusion-review/) *(summary)*, [148Apps](https://www.148apps.com/galcon/galcon-labs/) *(summary)*, [Wikipedia: Galcon 2](https://en.wikipedia.org/wiki/Galcon_2) (lists Billiards) |
| **Auralux: Constellations**, Orbits constellation (2016) | Some planets are "locked in orbits which eventually bring them dangerously close to enemy territory". McNeill's 2015 post asks "What if we had planets that moved around the level?" and lists "orbits" among the twists | Hey Poor Player and the Steam page call out moving planets. Steam achievements: "Dizzying" (beat every Orbits level, 18.5% of players) and "No Retreat" (win an Orbit level without ever losing an orbiting planet, 60.1%) *(summary)*. A reviewer says orbits and gamma rays break up the original's one dominant strategy *(summary)*. An Android reviewer says levels get harder with orbiting planets *(summary)* | [Game Developer, McNeill](https://www.gamedeveloper.com/game-platforms/auralux-constellations), [Hey Poor Player](https://www.heypoorplayer.com/2016/05/31/auralux-constellations-review/), [Steam page](https://store.steampowered.com/app/444130/Auralux_Constellations/), [Steam achievements](https://steamcommunity.com/stats/444130/achievements) *(summary)*, [Clickbliss](https://clickbliss.net/post/146132414684/auralux-constellations-review) *(summary)* |
| **Orbit Wars**, Kaggle Featured Simulation (opened 16 Apr 2026, about 4,700 teams) | A Planet Wars revival: planets inside radius 50 turn at a constant 0.025–0.05 rad/turn around a central sun, outer planets stand still, comets cross on ellipses, fleets fly straight and die in the sun. 500 turns, most total ships (planets plus fleets) wins | Entrants say a target's future position is not its current one: greedy nearest-planet dispatch failed because targets "rotated away during transit", stranding fleets for 40+ turns (self-reported). Rule-based agents predict orbital positions to solve intercept angles. A recap says the simplest agent beat the over-built ones | [Kaggle: Orbit Wars](https://www.kaggle.com/competitions/orbit-wars) (page text did not load; rules from a search *(summary)*), [Ceshine's recap, 2026-07-10](https://blog.ceshine.net/post/orbit-wars-2026-kaggle/), [VijaiKMathew/orbit-wars](https://github.com/VijaiKMathew/orbit-wars) (author's own claims), [MorS1337/orbit-wars](https://github.com/MorS1337/orbit-wars) *(summary)* |
| Planets Under Attack (Targem Games, 2012) | Missions include "rotating asteroid belts" and "changing star constellations"; the article does not say planets move | Not described | [Wikipedia](https://en.wikipedia.org/wiki/Planets_Under_Attack) |
| Osmos (Hemisphere Games, 2009) | Bodies orbit centers of gravity; not a flow-strategy game | Not read beyond a search summary; adjacent only | [Gaming Nexus interview](https://www.gamingnexus.com/Article/Osmos-Interview/Item2343.aspx) *(summary)* |
| Sins of a Solar Empire | Orbiting planets in 3D; a 4X/RTS, not a flow game | Not read | [Wikipedia](https://en.wikipedia.org/wiki/Sins_of_a_Solar_Empire) *(summary)* |

Looked for and not found with moving nodes: Eufloria, Mushroom Wars, Tentacle
Wars, Phage Wars, Little Stars for Little Wars, Solarmax. The searches found no
mention, which is not proof the games have none.

**Is Halofall's orbit twist new?** No. Galcon's Billiards (drift), Auralux's
Orbits (fixed orbits, the nearest match) and Orbit Wars (a sun, constant angular
speed) all moved the nodes first, so the PLAN's line that orbits are "the twist
that makes it ours" should not stand. What none of the sources show is an orbit
game built around standing streams that bend as worlds swing, a halo garrison
display, or windows as the central skill; Auralux treated orbits as one twist in
one of a dozen level packs. The plan's "ours" is the combination, not the orbit.

**What this changes in the PLAN.** The two best-documented lessons are Orbit
Wars' stranded fleets (a ship must aim where the target will be, which 0.4
already does) and Auralux's "No Retreat" achievement (an orbiting world that
swings toward an enemy is a world you may lose, so a threat from an orbit is a
design that players already read as a feature).

---

## Recommended, per Halofall question

### Q4 — How a match ends

**Recommended: keep the cap, and count ships in flight as well as on worlds.**
At the cap, the player with the most total ships (garrisons plus fleets) wins;
a tie is a draw. Both orbit-era benchmarks end this way: Planet Wars at 200
turns "the player with more ships" wins ([README](https://github.com/Franck-Dernoncourt/planet-wars)),
and Orbit Wars at 500 turns "the player with the most total ships (on planets +
in fleets)" wins ([recap](https://blog.ceshine.net/post/orbit-wars-2026-kaggle/)).
Galcon and Auralux end only on elimination ([Galcon 2](https://en.wikipedia.org/wiki/Galcon_2),
[Hey Poor Player](https://www.heypoorplayer.com/2016/05/31/auralux-constellations-review/)),
and Eufloria shows a stalemate is reachable: a Steam achievement asks for 500
losses each over about 15 minutes, and players do it on purpose ([thread](https://steamcommunity.com/app/41210/discussions/0/864945276448224799/)).
The PLAN's "hold every world, or most ships" is the same rule with an extra
branch; drop the branch, since holding every world already ends the match by
elimination. The ten-minute figure has no source; it is Halofall's number, and
1.6's 5% gate is what tunes it. Show the clock for the last minute.

### Q5 — Reach

**Recommended: build reach as a sim option that is off by default, and adopt
it (growing with a world's level, drawn as a ring around the picked world) only
if 1.6 shows a dominant opening or that windows do not matter without it.**
Eufloria is the one precedent: reach comes from each
owned asteroid's sphere of influence, bigger asteroids reach further, and the
targeting circle is drawn on screen ([manual](https://www.scribd.com/document/74178568/Eufloria-Manual) *(summary)*,
[The Stack](https://www.wurb.com/stack/archives/tag/eufloria) *(summary)*).
Planet Wars, Orbit Wars and Galcon have no range limit, so the orbit games found
rely on travel time alone to make timing matter. That is the honest weak point:
no source shows orbits need reach, and Orbit Wars shows windows matter through
travel time alone (fleets stranded when targets "rotated away"). Eufloria's rule
is also not a per-world ring: it is a combined empire sphere with stepping
stones, which is the reopen path if the per-level ring is not enough. A stream
whose target drifts out of reach pauses and resumes; no precedent was found and
the pause needs a drawn state, so 0.4's spike should try it first.

### Q6 — Sound

**Recommended: generated from play, built the way Mini Metro's is, with a fixed
score as the fallback if 3.4's ear test fails.** Auralux ships "a simple
procedural music system that adapts to the events in the game" ([emcneill.com](https://emcneill.com/games/)),
but one review calls its music "minimal but repetitive" and its sound effects
clashing ([Hey Poor Player](https://www.heypoorplayer.com/2016/05/31/auralux-constellations-review/)),
so generated is not enough by itself. Mini Metro is the better model: nearly all
sound is sample playback triggered by player actions, each line has a note and a
rhythm, the harmony is fixed per city, an "Arpeggio" module spreads clumped
events across time and honors only a few interactions in a short window, and the
system caps lines and trains so the sound stays manageable ([Designing Sound
interview](https://designingsound.org/2016/02/18/the-programmed-music-of-mini-metro-interview-with-rich-vreeland-disasterpeace/)).
For Halofall that means: one key per system, one voice per world on its orbit
period, a capture as a note quantized to the beat, a polyphony cap, and the music
at its most ambient when paused. Audio reads the sim and never feeds it, so the
integer-only rule does not bind it. No source shows this works in a flow-strategy game; the A/B in 3.4
is the test.

---

## Not verified

- Galcon's typical match length (2–5 minutes) and its multiplayer scene's age.
- The Auralux upgrade mechanic and how an Auralux level ends beyond "conquer all the planets"; State.io's developer, year and teaching; Planet Wars' exact travel-time and growth formulas.
- Destructoid's Galcon Fusion review (the page returned 403); its "swirling orbits" wording comes from a search summary. Gamezebo, which loaded, says only "drift".
- Orbit Wars' host and exact dates: the Kaggle page text did not load, and the search summary's dates disagree (June 16 and 23, July 7 and July 29, 2026).
- Eufloria's range numbers; whether Eufloria's asteroids move (the Wikipedia article is silent).
- Whether Tentacle Wars, Phage Wars, Little Stars for Little Wars, Solarmax or Nova Wars have moving nodes; Nova Wars was not searched.
- Rez and Lumines style generated audio was not searched; Osmos and Sins were read only as summaries.
- StrategyWiki returned 403, so which numbered level pack holds the orbit levels is unconfirmed; the Steam achievements name it the "Orbits constellation".
