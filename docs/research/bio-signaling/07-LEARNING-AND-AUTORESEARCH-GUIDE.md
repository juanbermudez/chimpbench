# ChimpBench v11: Plain-English Learning Guide, Tuning Handbook & Auto-Research Agent Playbook

**Document ID:** `07-LEARNING-AND-AUTORESEARCH-GUIDE.md`  
**Audience:** System builders, non-specialist reviewers, and future v11 auto-research agents  
**Writing Style:** Learning Sections (Levels 1–4, Glossary, Science Summary) follow **ASD-STE100 (Simplified Technical English)** — short active sentences, one clear idea per sentence, plain analogies, and exact biological accuracy.  
**Source of Truth:** [`bio_constellation_graph.json`](./bio_constellation_graph.json) (`50` nodes, `159` edges, `24` gates, `9` update rules, `8` readouts), [`verify_constellation.py`](./verify_constellation.py), [`04-neurosymbolic-bio-graph-spec.md`](./04-neurosymbolic-bio-graph-spec.md), [`05-scientific-review-opus.md`](./05-scientific-review-opus.md), [`06-prior-art-neurosymbolic-bio.md`](./06-prior-art-neurosymbolic-bio.md)

---

## How to Use This Guide

This guide climbs four clear levels. Start at Level 1 to see the whole picture in five minutes. Read Level 2 and Level 3 to see how hormones and memories guide a chimpanzee through daily life. Use Level 4 when you want to adjust the graph or direct an AI agent. Future RL engineering agents should follow Section 7 strictly.

Open [`bio_constellation_interactive.html`](./bio_constellation_interactive.html) alongside this guide to test every slider and story live.

---

## Level 1 — The Big Picture: How We Built It & Why

### Why ChimpBench Needed a Biological Signaling Graph

ChimpBench v8, v9, and v10 gave each chimpanzee a personal memory graph in LadybugDB. That graph remembered good fruit trees, bad trees, trusted allies, and snake zones. It lifted survival to zero deaths and pushed live snake safety to `68.4%`.

However, v10 still had four clear limits:
1. **Static learning speed:** Every chimp used the same fixed learning rates in calm moments and scary moments.
2. **Missing near-miss fear learning:** If a chimp dodged a viper without getting hurt, its body-change score stayed near zero. Without a threat-driven learning signal, the chimp learned too slowly from close calls.
3. **No structural analogies:** Knowing that Rival C is dangerous did not warn the chimp about Rival C's close ally D.
4. **One brain for every age:** A baby, a teenager, a nursing mother, and an elder all shared the exact same brain settings.

ChimpBench v11 solves these limits with a **4-layer biological constellation**. It stays **100% score-blind**. The graph reads only what a real chimpanzee can feel in its body or see in the forest. It never reads simulator answer keys or held-out test targets.

### The 4 Connected Layers at a Glance

```mermaid
flowchart LR
    L1["Layer 1: Body & Forest Sensors<br/>(10 Nodes)<br/>Energy, gut fill, thirst, daylight,<br/>wake load, threat, touch, rank,<br/>surprise, nursing"]
    L2["Layer 2: Hormone Constellation<br/>(21 Nodes)<br/>4 chemical teams running<br/>from seconds to weeks"]
    L3["Layer 3: Brain Circuits & Drives<br/>(8 Circuits + 7 Drives)<br/>Planner vs. Alarm seesaw,<br/>Maps vs. Habits, Clock vs. Sleep"]
    L4["Layer 4: LadybugDB Memory<br/>(4 Memory Tiers)<br/>Snapshots -> Entities/Links -><br/>Relational Analogies -> Action Rules"]

    L1 -->|"Live body & forest facts"| L2
    L2 -->|"Cross-talk & safety brakes"| L2
    L2 -->|"Tune brain switches"| L3
    L3 -->|"Tag & save experiences"| L4
    L4 -.->|"Guide next choices"| L3
    L3 -.->|"Overnight sleep filing"| L4
```

Think of the four layers as a four-step chain:
- **Layer 1 (10 Sensors):** These are raw body meters and eyes. Examples include blood energy, stomach fullness, daylight, and spotting a snake.
- **Layer 2 (21 Signals):** These are chemical messengers in the blood and brain. Fast signals react in seconds. Slow signals track days of hunger or stress.
- **Layer 3 (8 Circuits & 7 Drives):** Brain hubs weigh the chemicals and create clear urges. Examples include hunger, thirst, sleepiness, fear, friendship, status, and curiosity.
- **Layer 4 (4 Memory Tiers):** Hormones decide what the chimp writes into LadybugDB. Sleep reorganizes daily snapshots into general rules and analogies.

### How Independent Scientific Review (Opus 5.5) Made v11 Stronger

Before approving the design, an independent scientific critic audited every equation and citation (`05-scientific-review-opus.md`). The audit ran eigenvalue math and stress simulations on the graph. It caught real flaws that we fixed before locking v11:

| Problem Caught by Peer Review | Before Review (Draft 1) | After Fix (Approved v11.1.0) | Why It Matters to You |
| :--- | :--- | :--- | :--- |
| **Runaway stress lock-in** | Positive stress loops had eigenvalue `1.035` (`> 1.0`). Chronic stress could latch forever. | Added hippocampal and prefrontal stress brakes plus sleep/ally recovery. Eigenvalue dropped to **`0.6674`** (`<= 0.85`). | In the model, a stressed chimp recovers in **5 days** once safe (real primate recovery takes weeks). |
| **Erasing snake warnings** | Nightly `0.90` sleep decay shrank an unused snake memory to **`4%`** in 30 days. | Sleep now trims only noisy daytime gains and protects threat memories with a `60%` floor. | A single viper warning keeps **`86.0%`** strength after 30 nights. |
| **Fake analogies** | Early schemas compared simple lists of traits (mere appearance). | Upgraded to typed relationship graphs (Structure-Mapping Engine). | A chimp can now spot "my rival's ally" even if they never fought before. |
| **Merged map & habit hub** | Hippocampus and striatum sat in one combined node. | Split `hippocampus` (flexible maps) from `dorsal_striatum` (fast habits). | Stress now shifts chimps cleanly from slow thinking to fast survival habits. |
| **Missing 24-hour clock & wrong melatonin sign** | Clock and sleep switch sat together; adrenaline wrongly lowered melatonin. | Split `scn_clock` (24 h pacemaker) from `vlpo_sleep_switch`; fixed pineal sign. | Dawn cortisol rise, dusk thirst, and dark-triggered sleep work accurately. |
| **Target leakage & range shortcuts** | Draft mentioned held-out test IDs and used a hard-coded range multiplier. | Removed all held-out IDs and range shortcuts (`0` forbidden tokens verified). | Ranging now emerges naturally from energy load, carrying an infant, and fear. |

---

## Level 2 — The Hormone Constellation & Everyday Chimp Stories

Do not try to memorize 21 chemical names at once. Group them into **four everyday teams**. Every number in this section comes directly from running `python3 docs/research/bio-signaling/verify_constellation.py` on `bio_constellation_graph.json`.

### The 4 Chemical Teams (All 21 Layer-2 Nodes)

#### Team 1: The Fuel & Water Team (5 Hormones)
- **`ghrelin` (Empty-Stomach Bell):** Rises when the gut is empty and energy drops. It wakes up foraging search.
- **`insulin` (Sugar-Storage Guard):** Rises after eating sweet ripe fruit. It stores glucose and quiets hunger. Chronic stress weakens it.
- **`leptin` (Long-Term Fat Gauge):** Tracks stored body fat over days (`36 h` half-life). High leptin keeps foraging calm.
- **`cck_glp1` (Full-Belly Brake):** Fires fast when the stomach and hindgut stretch. Bulky leaves trigger this brake before calories recover.
- **`avp_osmotic` (Water-Saving & Volume Guard):** Conserves kidney water during dehydration (`ADH`) and signals severe fluid-volume loss (`Angiotensin II`).

#### Team 2: The Day/Night Clock Team (3 Signals)
- **`melatonin` (Darkness Gate):** Daylight shuts it off within minutes. Dusk turns it on so the sleep switch can flip.
- **`orexin` (Wake Stabilizer):** Bridges daytime clock signals, hunger, and danger into alert movement. It keeps a hungry chimp awake to find fruit.
- **`adenosine` (Sleep-Debt Sandglass):** Builds steadily during waking hours (`sleep_wake_load`) and clears during sleep via enzyme breakdown and reuptake. Separately, deep NREM sleep widens brain fluid space ~60% (shown in mice; Xie et al., 2013) to flush metabolic waste.

#### Team 3: The Danger, Status & Bonding Team (9 Signals)
- **`adrenaline_ne` (Instant Alarm & Focus Tuner):** Fires in seconds on threats. A medium level (`~0.35`) sharpens focus; a spike (`> 0.65`) switches off slow planning for rapid escape.
- **`cortisol_acute` (Alert Mobilizer):** Peaks gently at dawn and surges during crises to release blood sugar. Moderate acute spikes sharpen memory; very high spikes impair calm planning.
- **`allostatic_load` (Slow Stress-Wear Counter — `state_integrator`, not a hormone):** Accumulates over days when high cortisol stays unbuffered. It shrinks flexible memory capacity until safe sleep and allies clear it.
- **`oxytocin` (Us-vs.-Them Bonding Signal — NOT a universal love chemical):** With trusted allies, it calms the amygdala and lowers cortisol. Near border strangers, it boosts group unity and stops internal squabbling.
- **`avp_social` (Border & Guard Signal):** Acts opposite to oxytocin inside the amygdala. It raises territorial vigilance and mate/coalition guarding.
- **`beta_endorphin` (Comfort & "Liking" Opioid):** Released during social grooming, consolation, and ripe fruit meals. It soothes pain, creates warm attachment, and lowers stress.
- **`testosterone` (Status Amplifier — NOT a blind aggression switch):** Rises during rank contests or victories and drops after defeat. When cortisol is low, it boosts whichever behavior defends status in that setting.
- **`serotonin` (Patience & Impulse Brake):** Helps chimps build alliances and avoid reckless fights against stronger rivals. Chronic stress drains it.
- **`prolactin` (Mother-Care Signal):** Driven by nursing (`reproductive_care_cue`). It boosts protective vigilance and curbs risky long-distance wandering.

#### Team 4: The Learning & Memory-Gate Team (4 Neuromodulators)
- **`dopamine` ("Wanting" & Surprise Messenger — NOT simple pleasure):** Works on two channels. Slow **`da_tonic`** fuels motivated "wanting" and search vigor. Fast **`da_phasic`** fires a positive burst on pleasant surprises and a dip on disappointments.
- **`acetylcholine` (Read/Write Memory Switch):** High while awake so the brain records fresh snapshots. Drops low during deep sleep so the brain can replay and file them.
- **`endocannabinoid` (Calm-Reset Messenger):** Fires during safe revisits or post-fight grooming. It helps calm circuits put an inhibitory lid over outdated fears.
- **`bdnf` (Brain Growth Fertilizer):** Sets how strongly new memories and analogies can wire in. Highest in young chimps, lower in elders, and reduced by chronic stress.

---

### 4 Step-by-Step Everyday Chimp Stories (Real Numbers from `verify_constellation.py`)

#### Story 1: Seeing a Viper in the Path (15-Minute Crisis & 3-Hour Recovery)
1. **Calm start (11:00 AM):** An adult chimp forages calmly (`NE = 0.15`, `Cort = 0.21`). Its planning hub (`dlPFC = 0.69`) is firmly in charge over its alarm hub (`Amygdala = 0.05`).
2. **Sudden viper (`0.25 h` pulse):** The chimp spots a Gaboon viper on the trail (`acute_threat_cue = 0.92`). Within minutes, `adrenaline_ne` spikes to **`0.85`**. The brain flips control: `Amygdala` surges to **`0.86`** while slow `dlPFC` drops to **`0.43`**. Habit control (`dorsal_striatum`) rises from `0.43` to **`0.56`**. The chimp escapes and emits targeted alarm calls for ignorant groupmates.
3. **Learning from a close call:** The chimp escapes unhurt, so its body-change surprise is zero (`da_phasic = 0.00`). Even so, the score-blind threat teaching signal fires strongly (`delta_aversive = 0.54`, `G_amyg = 0.69`). The chimp wires strong avoidance onto that path and tags recent trail snapshots.
4. **Full recovery (`+3.0 h` later):** The party moves safely away. Fast alarm clearance and triple stress brakes calm the system. By 2:00 PM, `NE` drops to **`0.17`**, `Cort` settles at **`0.14`**, and calm planning regains control (`dlPFC = 0.72` vs. `Amygdala = 0.05`).

#### Story 2: Walking to a Ripe Fig Tree vs. an Empty Tree
1. **Spotting ripe figs:** A hungry chimp reaches a loaded fig crown. Seeing ripe fruit immediately eases its search tension (`arc_hypothalamus` dip).
2. **Eating & sharing the windfall:** Sweet fruit pulp raises blood sugar (`insulin` rises) and supplies preformed water (~75% water, calming thirst). Because the chimp is now getting full, slow "wanting" stays calm (`da_tonic = 0.40`). At the same moment, the unexpected feast fires a huge positive surprise (`da_phasic = +0.85`), wiring a strong **"Go"** memory for this tree. Sharing figs and grooming allies lift `oxytocin` (`0.71`) and `beta_endorphin` (the true **"liking"** feeling), keeping planning calm (`dlPFC = 0.68`, `Amygdala = 0.05`).
3. **Contrast — hitting an empty crown or eating bulky leaves:** An empty crown causes a negative `da_phasic` dip (`< 0`). That dip wires a **"No-Go"** memory so the chimp avoids wasting energy there. If the chimp eats fibrous leaves instead, `gut_fill` jumps to `0.82`. The `cck_glp1` full-belly brake then fires before body energy recovers. The chimp must pause and rest even while still hungry.

#### Story 3: Losing a Fight and Grooming an Ally
1. **After defeat:** A male loses a rank clash (`hierarchy_challenge_cue = 0.78`, `da_phasic = -0.55`). Cortisol rises (`0.45`) and the **Loser Effect** drops `testosterone` to **`0.04`**, lowering the odds of a costly rematch. The negative surprise wires a **"No-Go"** caution against challenging that stronger rival.
2. **Consolation and reconciliation:** A trusted ally comforts the loser, and the former opponents reunite with grooming (`social_bonding_cue = 0.82`). `Oxytocin` climbs to **`0.68`** alongside `beta_endorphin` and `endocannabinoid`.
3. **Smart learning without panic:** Because arousal stays moderate rather than overwhelming, hippocampal memory hits its **inverted-U sweet spot** (`G_hipp = 0.57` — highest of all scenarios!). The chimp clearly remembers the rival's rank and allies, while endocannabinoids and `dlPFC` (`0.54 > Amygdala 0.43`) soothe hostility so peaceful group life resumes.
4. **What if there are NO allies for 14 days?** In Scenario 7 (unbuffered chronic subordination), `allostatic_load` climbs to **`0.63`** and `BDNF` drops (`0.56`). Control shifts from flexible maps (`Hippocampus = 0.60`, `G_hipp = 0.21`) to rigid habits (`dorsal_striatum = 0.98`, `G_str = 0.99`, `Amygdala = 0.95`). Once safety and allies return, sleep and buffering lower `allostatic_load` below `0.30` (`0.29`) in **5 days** in the model (real primates recover more slowly, over weeks).

#### Story 4: How a Young Chimp, a Teenager, a Nursing Mother, and an Elder Think Differently
Look at all five life stages during the exact same calm morning walk (verified in `verify_constellation.py`):
- **Juvenile (0–7 yr):** Peak growth fertilizer (`BDNF = 1.00`), strong maternal `oxytocin` (`0.68`), and highest observational learning (`0.75`). It stays close to its mother and absorbs foraging skills rapidly (`Schema = 0.36`, very flexible).
- **Adolescent (8–13 yr):** Peak search drive (`da_tonic = 0.69`, `Explore = 0.69`) and slightly higher emotional reactivity (`Amygdala = 0.10`), paired with near-adult chimpanzee patience (`pfc_control_w = 0.68`). Females bias toward leaving for a new community and seeking resident-male protection; males stay home and start entering the rank ladder.
- **Prime Adult (14–34 yr):** Balanced planner (`dlPFC = 0.69`, `Amygdala = 0.05`, `Explore = 0.47`, `Schema = 0.60`). Uses both fresh maps and established schemas.
- **Lactating Mother:** High nursing `prolactin` (`0.80`) and maternal `oxytocin` (`0.89`, with clear headroom below `1.00`). Extra energy/water demand (`+32%`) and infant-carrying cost naturally lower risky wandering (`Explore = 0.09`) — with **zero hard-coded range cap**.
- **Elder (35+ yr):** Lower `BDNF` (`0.58`) and `da_tonic` (`0.39`), flatter daily cortisol slope, and higher age baseline stress (`A_load = 0.35`). Yet calm elders stay **clearly planner-led and peaceful** (`dlPFC = 0.65 >> Amygdala = 0.05`), relying on their deepest library of crystallized analogies (`Schema = 0.71`) and focusing grooming on trusted mutual friends (`social_selectivity = 0.92`).

---

## Level 3 — How Memories Become Habits and Analogies

```mermaid
flowchart TD
    E1["Tier 1: Episode & BioStateSnapshot<br/>(Waking sticky-note snapshot)<br/>Records who, where, hormone state,<br/>and a 1.5h synaptic tag"]
    E2["Tier 2: Entity & REL_LINK Graph<br/>(Personal dossiers + typed links)<br/>Place, Peer, OUTRANKS, ALLIED_WITH,<br/>LOST_CONFLICT_TO, EN_ROUTE_TO"]
    E3["Tier 3: Typed Relational Schema (SME)<br/>(Abstract relationship blueprints)<br/>1-to-1 role matching transfers warnings<br/>to brand-new peers or paths"]
    E4["Tier 4: PolicyRule Action Weights<br/>(w_go, w_nogo, w_ext)<br/>Striatal Go/No-Go + calm extinction lid"]

    E1 -->|"Direct & observational updates"| E2
    E1 -->|"Fast D1/D2 surprise & near-miss"| E4
    E2 -->|"Nighttime SWS replay (Low ACh)"| E3
    E3 -->|"Zero-shot SME analogy transfer"| E2
    E2 --> E4
    E3 -->|"SCHEMA_RULE prior"| E4
    E4 -.->|"Nighttime REM panic-trim &<br/>Non-erasing SHY cleanup (86% hazard kept)"| E4
```

Five plain analogies explain every memory equation in Layer 4:

1. **LTP & LTD ("Turning the Volume Up or Down"):**
   - **LTP (Long-Term Potentiation)** turns a memory connection's volume **UP**.
   - **LTD (Long-Term Depression)** turns that volume **DOWN**.
   - In the striatum (`dorsal_striatum`), every action keeps **two separate knobs**: a **"Go" knob (`w_go`, D1)** and a **"No-Go" knob (`w_nogo`, D2)**. A positive surprise (`da_phasic > 0`) turns **Go UP** and **No-Go DOWN**. A disappointment or viper near-miss (`delta_aversive > 0`) turns **No-Go UP** and **Go DOWN**.
2. **Synaptic Tagging & Capture ("Sticky Notes Waiting for an Important Moment"):**
   - Walking past a quiet bush sets a weak, fading **sticky note** (`synaptic_tag`, fades in `1.5 h`).
   - A ripe fig windfall or a viper within **±2.5 hours** triggers a wave of "permanent ink." Novel rewards release `P_hipp`, and threats release `P_amyg`.
   - Every recent sticky note captures that ink (`capture_score`), turning ordinary trail steps into lasting memories.
3. **Fear Extinction & Renewal ("Putting a Lid on an Old Alarm"):**
   - Safe visits to a former rival or old hazard zone do **not** erase `w_nogo`.
   - Instead, `endocannabinoid` and `dlPFC/vmPFC` build a separate **calm lid (`w_ext`)** over the alarm. The effective weight is $w_{\text{eff}} = w_{\text{go}} - \max(0, w_{\text{nogo}} - w_{\text{pfc}} \cdot w_{\text{ext}})$.
   - When the chimp is calm (`w_pfc` high), the lid holds fear down. When sudden panic or sleep debt drops `w_pfc`, the lid slips and old caution **renews automatically**.
4. **Overnight Sleep Consolidation ("The Nighttime Filing Cabinet"):**
   - When the chimp sleeps safely in a tree nest (`vlpo_sleep_switch = 0.98`), `acetylcholine` drops (`0.10`) and `adrenaline_ne` goes silent (`0.04`).
   - **Step 1 (Deep SWS Replay):** The brain replays high-capture snapshots, updates entity graphs, and extracts shared relational blueprints.
   - **Step 2 (REM Panic-Trimming):** REM sleep trims `35%` of raw panic charge while keeping the exact factual danger map.
   - **Step 3 (Non-Erasing SHY Cleanup):** Sleep trims noisy *new* daytime gains by `0.90` and deletes weak clutter (`< 0.15`). Dangerous snake and ambush rules stay protected by a `60%` floor. After 30 quiet nights, a viper warning keeps **`86.0%`** strength.
5. **True Relational Analogy ("Recognizing a Rival's Friend Without Ever Fighting Them"):**
   - Suppose you lost a fight to dominant **Male C**. You later watch **Male C** grooming and backing **Male D**. You have **never** interacted with **Male D** or with neutral **Male E** (`trust = 0, threat = 0, losses = 0` for both).
   - A simple trait-comparison list fails because D and E have identical personal stats.
   - Our **Structure-Mapping Engine (SME)** matches the *relationship triangle*: `(RIVAL)-[OUTRANKS]->(SELF)`, `(SELF)-[LOST_CONFLICT_TO]->(RIVAL)`, `(RIVAL)-[ALLIED_WITH]->(PROXY)`.
   - Binding `RIVAL = C, PROXY = D` fits every link (`score = 1.00`, transfer caution!). Trying `PROXY = E` breaks the ally link (`score = 0.40 < 0.70`, no transfer!).

---

## Level 4 — Your Control Panel: How You Can Steer & Adjust the Graph

You do not need to write math to guide ChimpBench v11. Every behavior traces back to clear knobs in `bio_constellation_graph.json`. Use this table to diagnose behavior and tell an agent exactly what to tune.

### Practical Troubleshooting Table ("If You See X → Adjust Y Lever")

| What You Observe in Simulated Chimps | Biological Lever to Adjust (`bio_constellation_graph.json`) | Direction | Watch Out For (Side Effects & Safety Limit) |
| :--- | :--- | :--- | :--- |
| Chimps ignore snakes or wander too close to hazards | `derived_readouts.delta_aversive.params.kappa_threat` (default `0.85`) or `acute_threat_cue -> amygdala_bla_cea` (`0.55`) | **Increase** slightly (`+0.05` to `+0.10`) | Too high makes chimps freeze or abandon food whenever any minor noise occurs. |
| Chimps stay fearful too long after a brief scare | `adrenaline_ne.decay_half_life_h` (`0.08 h`) or `cortisol_acute -> cortisol_acute` GR brake (`-0.35`) | **Shorten** half-life or **strengthen** GR brake | Never shrink GR brake; check `Test (ii)` recovers within `<= 3 h`. |
| Chimps stay stuck in chronic stress even after finding allies | `oxytocin -> allostatic_load` (`-0.18`) or `vlpo_sleep_switch -> allostatic_load` (`-0.22`) | **Strengthen** negative recovery edges | Keep `cortisol -> allostatic_load` (`0.55`) and `allostatic_load -> cortisol` (`0.12`) small so **`max Re(λ) <= 0.85`**. |
| Chimps sit eating low-calorie leaves instead of walking to fruit | `gut_fill -> cck_glp1` (`0.85`) or `ghrelin -> dopamine` (`0.28`) | **Keep** gut brake firm; **raise** `ghrelin -> dopamine` slightly | Too high `ghrelin -> dopamine` can cause restless travel without finishing meals. |
| Chimps drink repeatedly at a stream in loops | `sfo_ovlt_thirst` anticipatory quench (`tau = 0.25 h`) | **Keep** quench pulse active on `drink` | Removing quench causes polydipsia oscillation before water absorbs (`15–30 min`). |
| Chimps stay awake too late instead of nesting at dusk | `melatonin -> vlpo_sleep_switch` (`0.55`) or `adenosine -> vlpo_sleep_switch` (`0.65`) | **Increase** slightly (`+0.05`) | Ensure `cortisol -> vlpo_sleep_switch` (`-0.22`) stays far weaker than `adenosine + melatonin`. |
| Chimps start too many reckless fights with stronger males | `serotonin -> status_competition_drive` (`-0.26`) or `serotonin.baseline` (`0.55`) | **Strengthen** 5-HT brake | Do not set `testosterone` to zero; keep Challenge-Hypothesis responsiveness intact. |
| Chimps forget rare snake paths over multi-week runs | SHY high-capture/hazard floor (`0.60 * w_peak`) | **Maintain** at `>= 0.55` | Check `Test (iv)` retains `>= 50%` after 30 nights while pruning low-capture noise. |
| Elders act overly anxious or aggressive when calm | `elder.circuit_gating.pfc_control_w` (`0.84`) or `elder.circuit_gating.amygdala_gain` (`0.92`) | **Keep** `pfc > amyg` in calm baseline | Never double-count `elder` baseline `allostatic_load`; verify calm elder `PFC > AMYG`. |
| Teenagers look either too timid or wildly reckless | `adolescent.plasticity_modifiers.d1_go_gain` (`1.32`) and `novelty_explore_gain` (`1.40`) | **Adjust** risk gain without crushing `pfc_control_w` (`0.68`) | Keep chimpanzee-specific split: high risk-seeking with near-adult impulse patience. |

### The One Golden Safety Rule Before Any Change

After **any** edit to `bio_constellation_graph.json`, run one command:
```bash
python3 docs/research/bio-signaling/verify_constellation.py
```
If **`max Re(λ) > 0.85`**, or if any of the 5 dynamic/SME/SHY tests fail, **reject the edit**. That single red line protects you from runaway feedback loops, insomnia lock-in, memory erasure, and target leakage.

### Copy-Paste Guidance Prompt for Steering Future Agents

> *"Adjust `[lever name]` in `docs/research/bio-signaling/bio_constellation_graph.json` by `[small delta]` because I observed `[behavior]`. Do NOT touch `src/sim/`, `data/targets.json`, or any held-out targets. Run `python3 docs/research/bio-signaling/verify_constellation.py` and confirm exit code 0 with `max Re(λ) <= 0.85` before launching any dev rollout."*

---

## 5. Plain-English ASD-100 Glossary (26 Key Terms)

1. **Allostasis:** Adjusting body systems ahead of expected needs, not just reacting after damage happens.
2. **Allostatic Load (`allostatic_load`):** Cumulative multi-day wear-and-tear from prolonged unbuffered stress; a slow counter, not a hormone.
3. **Amygdala (`amygdala_bla_cea`):** The brain's fast alarm detector and emotional highlighter for threats and salient events.
4. **Arnsten Seesaw:** The rapid stress switch where rising adrenaline turns slow prefrontal planning off and fast threat reflexes on.
5. **BDNF (`bdnf`):** A growth protein that sets how strongly new memories and analogies can wire into brain circuits.
6. **Beta-Endorphin (`beta_endorphin`):** A natural opioid released by grooming and sweet food that creates calm comfort and "liking."
7. **Challenge Hypothesis:** The biological rule that testosterone rises during status contests to amplify rank-defending behavior, not blind aggression.
8. **Cortisol Awakening Response (CAR):** The normal morning cortisol rise timed by the body clock to mobilize waking energy.
9. **D1 "Go" vs. D2 "No-Go":** Two opposing striatal action pathways where dopamine bursts strengthen "Go" and dips strengthen "No-Go."
10. **dlPFC / vmPFC (`dlpfc_vmpfc`):** The brain's reflective planner, impulse brake, and calm lid over extinguished fears.
11. **Dopamine (`da_tonic` / `da_phasic`):** A dual messenger encoding motivated "wanting" (`da_tonic`) and surprise learning errors (`da_phasic`), not simple pleasure.
12. **Dorsal Striatum (`dorsal_striatum`):** The brain's fast habit engine that takes over from flexible planning under high stress.
13. **Eigenvalue Stability (`max Re(λ) <= 0.85`):** A local linearized check near resting balance, backed by recovery and perturbation tests (not a global proof).
14. **Endocannabinoids (`endocannabinoid`):** Retrograde brain signals that help calm circuits put an extinction lid over outdated fears.
15. **Extinction & Fear Renewal:** Covering an old fear with a calm prefrontal lid that can slip open again under sudden stress.
16. **Gut Ceiling (Wrangham):** The physical limit where bulky fibrous leaves fill the stomach before delivering enough calories.
17. **Hippocampus (`hippocampus`):** The flexible map-maker for places, episodes, and relationships that also brakes cortisol release.
18. **Inverted-U Curve (Yerkes–Dodson):** A bell-shaped response where moderate alertness works best, while too little or too much hurts performance.
19. **LTP / LTD:** Turning a memory connection's strength up (Long-Term Potentiation) or down (Long-Term Depression).
20. **Oxytocin (`oxytocin`):** A context-gated social hormone that buffers stress with allies and rallies group unity during outside threats.
21. **REM (Rapid Eye Movement Sleep):** A late-night sleep phase with high acetylcholine and silent adrenaline that trims raw panic while keeping factual maps.
22. **Score-Blindness:** A strict rule forbidding the agent from ever seeing simulator answer scores or held-out evaluation targets.
23. **SHY (Synaptic Homeostasis):** Nighttime sleep cleanup that trims daytime gains (Tononi & Cirelli, 2014); our v11 model adds a 60% floor to protect rare hazards.
24. **SME Relational Analogy:** Matching a 1-to-1 triangle of relationships (like "rival's ally") rather than superficial personal traits.
25. **SWS (Slow-Wave Sleep):** Deep early-night sleep with low acetylcholine when the hippocampus replays daily snapshots to extract general patterns.
26. **Synaptic Tagging & Capture (STC):** Temporary sticky notes on recent events that lock into long-term memory if a big surprise occurs within ±2.5 hours.

---

## 6. Where This Work Sits in Published Science (Summary of `06-prior-art-neurosymbolic-bio.md`)

Using digital hormones, emotions, or sleep replay to guide artificial agents is **not** brand new. It stands on nearly 30 years of research across four established fields:

| Research Tradition | Landmark Verified Papers | What This Field Built | What It Did NOT Combine |
| :--- | :--- | :--- | :--- |
| **1. Artificial Endocrine Systems & Primate Social ABMs** | Cañamero (1997); Hemelrijk (1999, *DomWorld*); Neal & Timmis (2003); Avila-García & Cañamero (2004); Vargas et al. (2005); Parisi & Petrosino (2010); Lones et al. (2014); Evers et al. (2014, *EMO-model*); Lewis & Cañamero (2016) | Hormonal robots, opioid-like hedonic control, and primate social ABMs with dominance (`DomWorld`) or anxiety/satisfaction emotional bookkeeping (`EMO-model`). | No 21-signal Sapolsky endocrine ODE constellation, no relational SME analogy graph, and no deep RL foundation policy fusion. |
| **2. Neuromodulated Cognitive Architectures & Neurorobots** | Doya (2002); Dörner (2003); Clopath et al. (2008, *STC*); Krichmar (2008, 2013); Soltoggio et al. (2008); Bach (2009, *MicroPsi*); Moerland et al. (2018); Tadros et al. (2022, *Sleep Replay*) | Mapped DA, 5-HT, NE, and ACh onto RL meta-parameters, built motivated node-nets (`MicroPsi`), modeled tag-trigger-consolidation (`Clopath`), and used sleep-like replay against forgetting (`Tadros`). | Focused on separate pieces (fast neuromodulators, abstract urges, or standalone sleep replay) without primate endocrine lifespan ODEs or SME analogy graphs. |
| **3. Homeostatic RL & Interoceptive Active Inference** | Konidaris & Barto (2006); Sterling (2012); Keramati & Gutkin (2014); Pezzulo et al. (2015); Seth & Friston (2016); Barrett (2017); Juechems & Summerfield (2019) | Showed formally (under HRL assumptions) that reward can emerge from reducing bodily distance (`dDrive`), explained allostasis, and grounded value in bodily states. | Mapped deficits directly to scalar rewards or mostly low-dimensional models without a 21-signal endocrine constellation or symbolic entity/analogy database. |
| **4. Cognitive Maps, SME & Agent Memory Graphs** | Gentner (1983); Falkenhainer et al. (1989); Behrens et al. (2018); Whittington et al. (2020, *TEM*); Garcez & Lamb (2023); Park et al. (2023); Gutiérrez et al. (2024, *HippoRAG*); Rasmussen et al. (2025, *Zep/Graphiti*) | Built formal 1-to-1 structural analogy matchers, hippocampal-entorhinal cognitive maps, and temporal knowledge graphs for LLM agents. | Modern agent memory graphs are disembodied: they use heuristic decay or LLM ratings, not endocrine stress curves, STC, D1/D2, fear renewal, or SHY sleep. |

### Honest Assessment: Established vs. Rare in ChimpBench v11

- **Already established (we build directly on these):** Many core parts already exist in published science. Homeostatic drive-reduction RL comes from Keramati & Gutkin (2014). Hormonal robot control comes from Cañamero (1997) and Neal & Timmis (2003). Primate emotional and dominance ABMs come from Hemelrijk (1999) and Evers et al. (2014). Neuromodulatory RL meta-parameters come from Doya (2002), motivated node-nets from Bach (2009), tag-trigger-consolidation from Clopath et al. (2008), and sleep-replay AI from Tadros et al. (2022). Formal 1-to-1 SME analogies come from Falkenhainer et al. (1989), and temporal agent graphs come from Gutiérrez et al. (2024) and Rasmussen et al. (2025).
- **What v11 is designed to combine (status: specified & verified in isolation; integration pending `v11a–v11d`):** ChimpBench v11 is designed to connect all three loops in one pipeline. First, it specifies a stability-audited 21-signal primate ODE constellation (`max Re(λ) = 0.6674`, reversible 14d chronic stress, 5 lifespan profiles). Second, those signals are designed to gate a 4-tier LadybugDB SME analogy graph with STC, D1/D2, near-miss learning, fear renewal, and non-erasing SHY (`86.0%` hazard retention). Third, this biological layer is designed to plug into ChimpBench's existing v9/v10 score-blind RL policy (`d1-Omni-2B`) during staged `v11a–v11d` integration.
- **Honest scientific caveat:** Exact numerical edge weights and gains in `bio_constellation_graph.json` are **calibrated modeling assumptions**, graded by `evidence_tier`. Their real-world behavioral payoff is **not yet tested in RL** and must be earned through staged ablation (`v11a → v11d`) against v10 champions.

---

## 7. Formal v11 Auto-Research Agent Playbook (For Future Engineering & RL Agents)

*This section is written as a strict operational contract for autonomous engineering and RL auto-research agents implementing and hill-climbing ChimpBench v11.*

### 7.1 Authoritative File Map

| Role | Path | Ownership / Mutability |
| :--- | :--- | :--- |
| **Single-Source Constellation Spec** | `docs/research/bio-signaling/bio_constellation_graph.json` | **Mutable (bounded)** — every edit MUST pass `verify_constellation.py` (`exit 0`) |
| **Executable Stability & Logic Gate** | `docs/research/bio-signaling/verify_constellation.py` | **Guardrail test** — NEVER weaken assertions (`max Re(λ) <= 0.85`, 0 forbidden tokens, recovery, SHY `>= 50%`, SME) |
| **Architectural Reference Spec** | `docs/research/bio-signaling/04-neurosymbolic-bio-graph-spec.md` | Specification & Cypher DDL reference |
| **Peer Review Record** | `docs/research/bio-signaling/05-scientific-review-opus.md` | Read-only audit baseline |
| **Score-Blind Feature Extractor** | `src/rl/bio-meta.ts` | **Mutable (additive only)** — expose factual `Chimp` / `BodyPercept` fields; NEVER read `candidate.score` or `candidate.reason` |
| **Homeostatic Drive Snapshot** | `src/rl/reward.ts` | **Read-only reference** for conserved drive definitions (`DEFAULT_HOMEOSTATIC_WEIGHTS`) |
| **New Bio-Signaling Engine (to build)** | `training/v2/bio_signaling.py` | **New v11a module** — loads `bio_constellation_graph.json` directly with `dt_sub <= 0.035 h` |
| **Embedded LadybugDB Memory** | `training/v2/ladybug_memory.py` | **Mutable (v11c)** — backward-compatible migration behind `LadybugMemoryConfig.mode = "v11_bio_hierarchy"` |
| **Closed-Loop MPO Trainer & Eval** | `training/v2/d1_rl.py`, `training/v2/d1_omni_backend.py` | **Mutable (v11b/v11d)** — keep Champion-Anchored KL (`ref_weights()`), v9.2 Ridge Critic, and AdamW reset on rollback |
| **Sealed Simulator & Targets** | `src/sim/`, `src/field/`, `src/compare/`, `data/targets.json` | **STRICTLY IMMUTABLE & UNREADABLE FOR TUNING** (`protocolHashMatch = true` mandatory) |

### 7.2 Staged v11 Implementation & Hill-Climbing Roadmap

Implement and ablate **one stage at a time**, anchoring each promotion strictly on Dev Tier-1 (`DEV_SEEDS = [48, 7, 13, 29]`), fitted dev diagnostics (`T-ACT-2`, `T-PTY-1`), hydration/nesting sanity, and closed-loop live threats (`eval-threats`):

1. **Stage `v11a` — L2 Biological Signaling Engine (`bio-meta.ts` + `training/v2/bio_signaling.py`):**
   - Add optional factual fields to `BioDecisionMeta` (`stage`, `sex`, `age`, `lactating`, `swelling`, `isAlpha`, `rankOrder`, `hindFill`, `sleepPressure`, `clock`, `affiliation`, `acute`, `arousal`, `daylight`, `allyCountInParty`, visible peer-action digests).
   - Port `JSONConstellationSimulator` into `training/v2/bio_signaling.py` reading `bio_constellation_graph.json` directly (`dt_sub <= 0.035 h`; engineering target `< 0.5 ms` per chimp step).
   - **Unit gate:** Verify 100% numerical parity with `verify_constellation.py` and verify zero regression when `bio_feel` context injection is toggled off/on.
2. **Stage `v11b` — L3 Circuit Arbitration & Continuous Bio-Gated Threat Fusion:**
   - Replace binary `mode="threat_fusion"` with continuous arbitration $\lambda_{\text{threat}}(t) = \lambda_{\max,\text{thr}} \cdot \sigma(6(w_{\text{amyg}} + 0.3\,x_{\text{str}} - 0.60))$ and $\lambda_{\text{delib}}(t) = \lambda_{\max,\text{delib}} \cdot w_{\text{pfc}} \cdot \text{schema\_inertia}(\text{stage})$ (strictly bounded $|\psi| \le 1.4$).
   - **Promotion gate:** Match or beat v10 live threats (`>= 68.4%` snake, `100%` small-party retreat, `>= 92.3%` large-party confront) with `0` deaths and no calm-foraging Dev regression.
3. **Stage `v11c` — L4 Hierarchical LadybugDB (`D1/D2/eCB`, Near-Miss `delta_aversive`, Non-Erasing SHY & Typed SME Analogy):**
   - Apply backward-compatible Cypher schema migration (`BioStateSnapshot`, `REL_LINK_*`, `Schema`, `SchemaRole`, `SCHEMA_REL`, `SCHEMA_RULE`, extended `Episode`/`PolicyRule` columns).
   - Wire `da_phasic`, `delta_aversive = max(-delta_t, 0.85 * acute_threat_cue * G_amyg)`, dual-channel STC (`P_hipp`/`P_amyg`, `±2.5 h`), `G_str`-gated D1-Go / `G_amyg`-gated D2-NoGo, `eCB * w_pfc` extinction (`w_ext`), Lonsdorf observational episodes, 3-stage dawn `consolidate_sleep()` (SWS + SME abstraction $\to$ REM `0.35` panic trim $\to$ non-erasing increment SHY with `0.60 * w_peak` hazard floor), and 1-to-1 SME transfer (`>= 0.70` match threshold).
   - **Promotion gate:** Verify measurable multi-day Dev improvement (`2d` Dev Tier-1, fitted dev foraging/party diagnostics, persistent snake-sector memory across multi-day rollouts).
4. **Stage `v11d` — Lifespan Modifiers & Closed-Loop `d1-Omni-2B` MPO Co-Training:**
   - Activate all 5 primate life-history profiles (`juvenile`, sex-specific `adolescent`, `prime_adult`, `lactating_mother`, `elder`) strictly from factual `Chimp.stage`, `sex`, and `lactating`.
   - Co-train LoRA adapter on `d1-Omni-2B` using v9.2 Ridge Critic (`corr(A_t, initial_cost) ≈ 0.000`), Champion-Anchored Trust-Region KL (`ref_weights()`), and AdamW moment reset on every monotonic rollback.
   - **Final step (ONE-SHOT ONLY):** After freezing the winning dev champion, run `eval-sealed` (`SEALED_SEEDS_7D = [101, 107, 113]`) **once** and verify `protocolHashMatch = true`.

### 7.3 Mutable Search Space vs. Hard Non-Negotiable Guardrails

| Allowed Mutable Axes (Single-Axis Ablations Only) | Strictly Forbidden / Hard Guardrails |
| :--- | :--- |
| Continuous fusion caps $\lambda_{\max,\text{thr}} \in [0.5, 1.1]$, $\lambda_{\max,\text{delib}} \in [0.0, 0.45]$ | **NEVER** read `data/targets.json` held-out targets or tune toward held-out bands |
| Plasticity rates $\eta_{\text{D1}}, \eta_{\text{D2}}, \eta_{\text{ext}}$, `kappa_threat`, Tse hyperparameter $\alpha_{\text{tse}} \in [1.5, 3.0]$ | **NEVER** read `candidate.score` or `candidate.reason` anywhere in `bio-meta.ts`, `bio_signaling.py`, or `ladybug_memory.py` |
| SME transfer threshold $\theta_{\text{SME}} \in [0.65, 0.85]$ and prompt budget (`max_graph_rules`, `bio_feel` verbosity) | **NEVER** edit `src/sim/`, `src/field/`, `src/compare/`, or `data/targets.json` |
| Small bounded edge-weight perturbations in `bio_constellation_graph.json` (only if `verify_constellation.py` passes!) | **NEVER** re-introduce hard-coded behavioral range multipliers or skip `verify_constellation.py` (`max Re(λ) <= 0.85`) |
| MPO learning rate, KL weight, critic horizon $H \in [4, 6]\text{ h}$, inference temperature $T \in [0.80, 0.95]$ | **NEVER** accept an iteration that degrades Dev Tier-1 or introduces deaths — always execute monotonic rollback + AdamW reset |

### 7.4 Mandatory Pre-Rollout Checklist (Execute Before Every Campaign Step)

1. Run `python3 docs/research/bio-signaling/verify_constellation.py` $\to$ require **`exit 0`**, **`max Re(λ) <= 0.85`**, and **`0` disallowed target IDs** (regex scan rejects every `T-[A-Z]+-\d+` outside the explicit fitted allowlist `{"T-ACT-2", "T-PTY-1"}` across `bio_constellation_graph.json`, `04`, `06`, and `07`).
2. Run score-blindness grep & unit test on `src/rl/bio-meta.ts` and `training/v2/` $\to$ confirm zero access to `candidate.score` / `candidate.reason`.
3. Record git diff & hypothesis for the **single mutated axis** in the experiment log.
4. Run Dev Tier-1 (`1d` / `2d`) + `eval-threats`; apply strict **`KEEP / DISCARD`** promotion rule (rollback + reset optimizer moments on regression).
5. Only after all dev stages (`v11a`–`v11d`) converge and freeze, run the **one-shot 7-day sealed exam** and confirm `protocolHashMatch = true`.
