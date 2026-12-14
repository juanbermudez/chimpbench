# Stress, Threat, Social Bonding & Primate Hierarchy Neuroendocrinology (Sapolsky Framework)

**Document ID:** `02-stress-social-sapolsky.md`  
**Swarm Pillar:** Stress, Threat, Social Affiliation, Dominance & Allostatic Regulation  
**Target System:** ChimpBench v11 Biological Signaling Emulator & Hierarchical LadybugDB Memory/Analogy Graph (score-blind perceptual/interoceptive pipeline)

---

## Executive Summary & Core Sapolsky Anti-Reductionist Principles

Designing a biologically faithful primate neuroendocrine emulator for simulated wild chimpanzees (*Pan troglodytes*) requires explicitly avoiding four pervasive pop-neuroscience myths identified across Robert Sapolsky's syntheses (*Why Zebras Don't Get Ulcers*, 2004; *Behave*, 2017) and wild primate field endocrinology:

1. **Multi-Timescale Causal Fusion, Not Single-Variable Reflexes:** A single behavioral decision at $t = 0$ (e.g., flee a viper, share ripe fruit, reconcile after a rank display, or patrol a territorial border) is the nonlinear superposition of 1-second limbic-prefrontal firing, seconds-to-minutes catecholamine/neuropeptide shifts, hours-to-days steroid hormone gating, and weeks-to-lifespan allostatic remodeling and dominance history (Sapolsky, 2017).
2. **Cortisol Is Biphasic (Acute Adaptation vs. Chronic Allostatic Load):** Short-term glucocorticoid (cortisol) elevation is *adaptive*—mobilizing glucose, sharpening threat vigilance, and enhancing emotional memory consolidation in concert with basolateral amygdala norepinephrine (McEwen, 1998; Roozendaal, McEwen & Chattarji, 2009). Pathological impairment (dlPFC executive collapse, hippocampal BDNF suppression, glucocorticoid-receptor resistance, rigid amygdala fear bias) emerges specifically under *extreme acute overload* (inverted-U) or *chronic unbuffered elevation* (McEwen & Wingfield, 2003; Arnsten, 2009; Sapolsky, Krey & McEwen, 1986).
3. **Oxytocin Is Parochial & Context-Gated, Not a "Universal Love Hormone":** Oxytocin enhances in-group affiliation, grooming trust, reconciliation, maternal care, and amygdala fear suppression toward *bonded allies*, while simultaneously heightening in-group cohesion and out-group vigilance/defensiveness ("tend-and-defend") during territorial or intergroup conflict (De Dreu et al., 2010; Samuni et al., 2017; Sapolsky, 2017).
4. **Testosterone Amplifies Status-Maintenance Context, Not Blind Aggression:** Under the Challenge Hypothesis (Wingfield et al., 1990; Muller & Wrangham, 2004) and Sapolsky's status-amplification synthesis (Eisenegger et al., 2010; Sapolsky, 2017), testosterone does not manufacture aggression *de novo*; it lowers the threshold for status-relevant behavior—amplifying agonistic display during rank instability *or* prosocial generosity/coalition-building when reputation maintains rank—and is dynamically gated by cortisol (Dual-Hormone Hypothesis; Mehta & Josephs, 2010). Likewise, primate dominance stress is non-monotonic: stable subordinates *and* energetically taxed alpha males can both exhibit elevated glucocorticoids depending on hierarchy stability, energetic load, and social support (Sapolsky, 2005; Gesquiere et al., 2011).

---

## 1. Robert Sapolsky's Multi-Timescale Behavioral Framework

In *Behave* (2017) and *Why Zebras Don't Get Ulcers* (2004), grounded in three decades of wild Kenyan olive baboon (*Papio anubis*) field neuroendocrinology (Sapolsky, 1989, 2005; Sapolsky & Ray, 1989), Sapolsky organizes the biological causation of any primate action along a nested temporal ladder backward from the decision instant $t = 0$:

| Sapolsky Horizon | Biological Substrates & Circuits | Core Mechanism | ChimpBench / LadybugDB Mapping |
| :--- | :--- | :--- | :--- |
| **1 Second Before (`1s`)** | **Amygdala** (BLA salience / CeA fear output), **dlPFC** (working memory & deliberation), **vmPFC/OFC** (value integration & extinction), **Insula** (visceral interoception, injury, disgust/social distress), **dACC** (conflict monitoring & risk/effort cost), **Dorsal Striatum** (habitual policy execution) | Fast glutamatergic/GABAergic competition between deliberative fronto-striatal evaluation and reflex limbic-striatal threat/habit circuits. | Single-step decision arbitration (`w_pfc` vs. `w_amyg`) fusing neural policy $p_{\text{neural}}$ with Ladybug graph prior $\psi_{\text{graph}}$ (`stimuli`, `options`). |
| **Seconds to Minutes (`s–min`)** | **SAM Axis** (Epinephrine / Adrenaline), **Locus Coeruleus Norepinephrine (LC-NE)**, phasic **5-HT**, **Oxytocin (OT)** pulses, central **AVP**, **β-Endorphin** | Rapid autonomic arousal, adaptive gain tuning (exploit vs. explore/scan), acute C-tactile grooming analgesia, immediate CeA fear damping or amplification. | Fast state variables updated every decision step (`acute`, `vigilanceDebt`, `bioDelta`, grooming/alarm events, `partySize`). |
| **Hours to Days (`hr–day`)** | **HPA Axis Cortisol** (genomic + non-genomic MR/GR signaling), **Testosterone (T)** challenge reactivity, **Post-conflict recovery** trajectories | Shifts sensitivity of 1-second circuits: alters amygdala excitability, dlPFC dendritic gain, status-challenge thresholds, glucose mobilization, and sleep consolidation. | Slow-decaying hormone states (`stress`, `dominanceTerm`, `arousal`, `recentAggression`, `lastConflict`, `sleepDebt`, `consolidate_sleep()`). |
| **Weeks to Lifespan (`wk–lifespan`)** | **Allostatic Load** (`allostatic_load`), hippocampal **GR downregulation**, dendritic remodeling (hippocampus/mPFC retraction vs. BLA hypertrophy), **dominance rank history**, social bond network, life-history stage | Structural plasticity & baseline setpoint drift: determines resilience vs. vulnerability, hierarchy coping style, and crystallized social schemas. | Persistent LadybugDB `Peer` trust/rank edges, `Place` hazard schemas, `Schema/Analogy` abstractions, `PolicyRule` priors, `elo`/`rankOrder`, `allies`, `stage`, `lactating`. |

### Key Field Lessons from Sapolsky's Kenyan Olive Baboon Studies

Sapolsky's field studies on free-ranging *Papio anubis* in the Serengeti/Masai Mara (Sapolsky, 1989; Sapolsky & Ray, 1989; Sapolsky, 2005) established four principles directly transferable to ChimpBench's wild chimpanzee ecology:

1. **CNS Origin of Subordination Hypercortisolism:** Socially subordinate males in stable hierarchies exhibit elevated basal cortisol and blunted dexamethasone negative feedback originating at the central (hypothalamic/hippocampal) level, not adrenal hypertrophy alone (Sapolsky, 1989).
2. **Coping Style & Discrimination Matter More Than Raw Rank:** Even among high-ranking males, basal cortisol stays low *only* when the individual accurately discriminates threatening vs. neutral social proximity, initiates control when challenged, exhibits clear post-contest behavioral differentiation between winning and losing, and has affiliative social outlets (Sapolsky & Ray, 1989).
3. **Predictability, Control, and Outlets:** Psychological stressors amplify HPA activation primarily when threats are *unpredictable*, *uncontrollable*, and lack *social buffering outlets* (Sapolsky, 2004, 2005). In ChimpBench, this maps cleanly to `vigilanceDebt` (low visibility of own group), `nearBorder` + `strangersHeard` (uncertain rival proximity), and `loneliness` (absence of allies).
4. **Hierarchy Stability Flips the Stress Gradient:** When a dominance hierarchy is stable, subordinates pay the chronic psychosocial HPA tax; during rank instability/takeovers, high-ranking males and challengers spike highest in glucocorticoids (Sapolsky, 2005).

---

## 2. Acute Threat, Fear & Stress Response

### 2.1 Dual-Axis Architecture: SAM (Fast) vs. HPA (Sustained)

Primate threat physiology deploys two temporally staggered axes that must remain distinct nodes in the digital signaling emulator:

1. **Sympathetic-Adrenomedullary (SAM) Axis & Central LC-NE (`adrenaline_ne`, timescale: `1s–min`):**
   - **Pathway:** Sensory threat (e.g., viper encounter, predator call, sudden rival charge) activates the Basolateral Amygdala (BLA) $\rightarrow$ Central Amygdala (CeA) $\rightarrow$ brainstem Locus Coeruleus (LC, releasing central **Norepinephrine [NE]** across cortex, hippocampus, and BLA) and sympathetic preganglionic neurons $\rightarrow$ adrenal medulla (releasing peripheral **Epinephrine/Adrenaline**).
   - **Adaptive Gain Dynamics (Aston-Jones & Cohen, 2005):** LC-NE operates on an **inverted-U** curve:
     - *Low tonic LC-NE:* drowsy, low alertness.
     - *Moderate tonic + crisp phasic LC-NE:* optimal focused task engagement (exploitation of current foraging/social plan).
     - *High tonic LC-NE:* broad environmental scanning, threat vigilance, disengagement from routine foraging, and rapid motor readiness (fight/flight/climb).
   - **Half-life:** Fast clearance (seconds to ~5–15 minutes once threat resolves), mapping directly to ChimpBench's `acute` arousal and `vigilanceDebt`.

2. **Hypothalamic-Pituitary-Adrenal (HPA) Axis (`cortisol_acute`, timescale: `15 min–hours`):**
   - **Pathway:** CeA/BNST disinhibit the hypothalamic Paraventricular Nucleus (PVN) $\rightarrow$ **CRH** (plus co-secreted **AVP** potentiating pituitary drive) $\rightarrow$ Anterior Pituitary **ACTH** $\rightarrow$ Adrenal Cortex **Cortisol** (primary glucocorticoid in primates).
   - **Dual-Receptor Brain Sensing (MR vs. GR):**
     - **Mineralocorticoid Receptors (MR):** High affinity (~10× GR), largely occupied at circadian trough/baseline; maintain tonic hippocampal excitability and basal appraisal.
     - **Glucocorticoid Receptors (GR):** Lower affinity, progressively occupied during stress peaks and circadian morning rise; mediate **negative feedback** at the hippocampus, mPFC, and PVN/pituitary to shut off CRH/ACTH once the stressor resolves (Sapolsky, Krey & McEwen, 1986; McEwen, 1998).
   - **Peripheral Action:** Mobilizes blood glucose (gluconeogenesis, lipolysis), shifts cardiovascular tone, and transiently suppresses non-urgent anabolic processes (digestion, growth, reproduction, slow immune repair) to fund immediate survival (Sapolsky, 2004).

### 2.2 The Amygdala–PFC Seesaw (Arnsten, 2009)

A centerpiece mechanism for ChimpBench's decision arbitration is Amy Arnsten's (2009) catecholamine-gated switch between reflective **dlPFC** control and reflexive **Amygdala / Dorsal Striatum** control:

- **Under Calm / Optimal Arousal:** Moderate NE binds high-affinity $\alpha_{2A}$-adrenoceptors on dlPFC layer III dendritic spines, closing HCN (hyperpolarization-activated cyclic nucleotide-gated) channels and *strengthening* recurrent network connectivity for working memory, multi-step route planning, impulse control, and top-down suppression of amygdala reactivity.
- **Under Acute Uncontrollable Stress:** Surging NE engages lower-affinity $\alpha_1$- and $\beta_1$-adrenoceptors (triggering $\text{Ca}^{2+}$-PKC and cAMP-PKA cascades) while surging VTA dopamine over-activates D1 receptors, opening HCN and KCNQ potassium channels that **rapidly take dlPFC working memory offline**. Simultaneously, the exact same high catecholamine + glucocorticoid surge *enhances* BLA threat reflexes and dorsal striatal habitual/escape policies (Arnsten, 2009; Roozendaal, McEwen & Chattarji, 2009).

**Digital Arbitration Gate for ChimpBench:**
Let $N = \text{adrenaline\_ne} \in [0,1]$, $C = \text{cortisol\_acute} \in [0,1]$, $A = \text{allostatic\_load} \in [0,1]$, $S = \text{serotonin} \in [0,1]$, and $O_{\text{in}} = \text{oxytocin} \cdot \mathbb{I}_{\text{in-group}} \in [0,1]$. Define an inverted-U catecholamine-cortisol efficiency curve for dlPFC control:
$$w_{\text{pfc}} = \text{clip}_{[0.10, 0.95]}\!\Big(0.25 + 0.55 \cdot \exp\!\big(-4.5\,(N - 0.35)^2\big)\cdot(1 - 0.55\,C^2) + 0.20\,S - 0.35\,A\Big)$$
$$w_{\text{amyg}} = \text{clip}_{[0.05, 0.95]}\!\Big(0.10 + 0.50\,N + 0.30\,C + 0.25\,A - 0.35\,O_{\text{in}} - 0.25\,w_{\text{pfc}}\Big)$$
- When $N \approx 0.35$ and $C$ is low-to-moderate, $w_{\text{pfc}}$ peaks: the chimpanzee weighs long-horizon tree crops (`Place`), ally positions, and nuanced social schemas (`Schema/Analogy`).
- During a sudden viper or rival ambush ($N \to 0.9, C \to 0.7$), $w_{\text{pfc}}$ collapses and $w_{\text{amyg}}$ dominates: execution shifts immediately to fast defensive/escape heuristics (`flee`, alarm-vocalization, high-salience threat `PolicyRule` priors).

### 2.3 McEwen's Allostasis & Allostatic Load (Acute vs. Chronic Cortisol)

Following McEwen (1998) and McEwen & Wingfield (2003), **allostasis** ("stability through change") is the active deployment of SAM/HPA mediators to meet environmental demands, whereas **allostatic load** (`allostatic_load`, timescale: `days–weeks`) is the cumulative neurobiological wear-and-tear arising from four failure modes: (1) repeated unbuffered stressor hits, (2) failure to habituate, (3) delayed HPA shut-off, or (4) inadequate response causing inflammatory compensation.

McEwen & Wingfield (2003) formalize two distinct ecological overload regimes critical for ChimpBench:
- **Type 1 Allostatic Overload (Energetic Deficit):** Energy demand exceeds intake (`relReserve` severely negative, `energyDeficit` high, `injury` or `sick` active). Triggers an emergency life-history state—elevated cortisol mobilizes reserves, suppresses social/reproductive play, and prioritizes survival foraging/rest.
- **Type 2 Allostatic Overload (Chronic Psychosocial Stress):** Energy supply may be adequate, yet chronic social subordination (`dominanceTerm` high), frequent aggression (`recentAggression`), persistent border threats (`nearBorder`), or chronic social isolation (`loneliness` high) keeps HPA tone elevated.

**Structural Neuroplastic Consequences of High `allostatic_load`:**
- **Hippocampus (CA3) & mPFC:** Dendritic spine retraction and suppression of **BDNF** expression (Smith et al., 1995; Roozendaal, McEwen & Chattarji, 2009), impairing flexible spatial/relational memory updating and weakening top-down executive inhibition.
- **Glucocorticoid Cascade / Feedback Blunting:** Chronic glucocorticoid exposure downregulates hippocampal GR density, progressively weakening HPA negative feedback and prolonging cortisol recovery after future stressors (Sapolsky, Krey & McEwen, 1986).
- **Basolateral Amygdala (BLA):** Opposite remodeling—chronic stress induces *dendritic hypertrophy* in BLA neurons, locking in heightened threat reactivity and bias toward defensive threat schemas (Roozendaal, McEwen & Chattarji, 2009).

### 2.4 Primate Predator, Viper & Intergroup Threat Ecology

Wild chimpanzees face two sharply distinct classes of acute threat that engage SAM/HPA and social circuits differently:

1. **Predator & Viper Encounters (`stimuli` = viper/predator):** Wild chimpanzees exhibit remarkably calibrated snake-threat behavior—rather than blind panic, individuals discovering a camouflaged viper or python emit targeted alarm vocalizations ("alert hoos") selectively when nearby group members are *ignorant* of the hazard, persisting until allies move safely clear (Crockford et al., 2012). Neurobiologically, acute BLA + LC-NE activation pairs with intact in-group social monitoring (oxytocin/vmPFC) to drive rapid hazard avoidance *plus* prosocial warning and high-salience spatial tagging of the `Place` / sector (`zoneKey`).
2. **Territorial Border Patrols & Intergroup Encounters (`nearBorder`, `strangersSeen`, `strangersHeard`, `partyAdultMales`):** Intergroup encounters in *Pan troglodytes* are among the highest-stakes stressors in primate ecology, triggering sharp spikes in **both** urinary cortisol (Wittig et al., 2016) and urinary **oxytocin** (Samuni et al., 2017). Risk assessment is numerically sensitive: chimpanzees evaluate own-party adult male count (`partyAdultMales`) against perceived rival strength (`strangersSeen`/`strangersHeard`), shifting between cohesive border defense/patrol (when numerically advantaged + high oxytocin) and silent rapid retreat (when outnumbered + high `adrenaline_ne` / `cortisol_acute`).

---

## 3. Social Bonding, Cooperation & Affiliation

### 3.1 Oxytocin (OT): Context-Dependent In-Group Bonding & Out-Group Parochialism

In ChimpBench, `oxytocin` (`0.0–1.0`, half-life ~15–60 min for central behavioral reactivity) MUST be modeled as a **context-gated social salience & parochial bonding neuropeptide**, never an unconditional prosocial scalar (Sapolsky, 2017):

- **In-Group Affiliation, Grooming & Trust:** In wild chimpanzees, urinary oxytocin rises specifically after grooming with *bonded partners* (both kin and unrelated allies), reinforcing mutual trust, food sharing, and cooperative coalition formation (Crockford et al., 2013).
- **Neural Fear-Damping Mechanism (Circuit-Specific):** In the Central Amygdala (CeA), oxytocin excites GABAergic interneurons in the lateral division (**CeL**), which in turn *inhibit* fear-output projection neurons in the medial division (**CeM**) projecting to brainstem autonomic centers (Huber, Veinante & Stoop, 2005; Kirsch et al., 2005). This lowers social wariness and enables close-proximity grooming, food sharing, and post-conflict reconciliation.
- **Out-Group Defensiveness & Parochial Altruism ("Tend-and-Defend"):** In humans, intranasal oxytocin elevates in-group trust and sacrifice *while simultaneously promoting defensive aggression toward threatening out-groups* (De Dreu et al., 2010). Crucially, this exact mechanism is conserved in wild chimpanzees: Samuni et al. (2017) demonstrated that urinary oxytocin surges immediately *before* (border-patrol anticipation) and *during* intergroup conflicts in Taï chimpanzees, correlating with tight in-group cohesion and coordinated collective defense against rival communities.
- **Maternal Care Coupling:** In lactating/maternal chimpanzees (`lactating = true`), elevated basal oxytocin + prolactin simultaneously intensifies infant vigilance/care and maternal defensiveness against threats.

**Signed Context-Gating Rule for the Constellation Graph (`~` conditional edge):**
- **Target = Bonded Ally / In-Group (`Peer.relation` $\in \{\text{ally}, \text{kin}, \text{groupmate}\}$):** `oxytocin` $\xrightarrow{-}$ `amygdala_threat_gate`, `oxytocin` $\xrightarrow{+}$ `affiliation_drive` (grooming, sharing, reconciliation), `oxytocin` $\xrightarrow{-}$ `cortisol_acute` (social buffering).
- **Target = Out-Group / Stranger (`strangersSeen > 0` or `strangersHeard > 0` or `nearBorder`):** `oxytocin` $\xrightarrow{+}$ `coalition_defense_drive` (tight in-group cohesion + parochial territorial vigilance/defense).

### 3.2 Arginine Vasopressin (AVP): Osmotic vs. Social-Territorial Bifurcation

Arginine Vasopressin (AVP) serves two anatomically separable roles that our emulator must coordinate cleanly between Pillar 1 (`@metabolic-lit`) and Pillar 2 (`@social-stress-lit`):

1. **Peripheral / Hypothalamic Osmotic AVP (ADH):** Released from posterior pituitary in response to plasma hyperosmolality (`waterDeficit`) to conserve renal water (covered in `01-metabolic-circadian.md`).
2. **Central Limbic / Social AVP (`avp_social` via V1a receptors):** Released within the BNST, lateral septum, ventral pallidum, and Central Amygdala (Young & Wang, 2004).
   - **Opposite Amygdala Action to Oxytocin:** Whereas oxytocin inhibits CeM fear/aggression output via CeL GABAergic interneurons, **AVP directly excites CeM output neurons** (Huber, Veinante & Stoop, 2005).
   - **Behavioral Function:** Promotes territorial patrolling, partner/coalition guarding, social recognition memory, and vigilant defensive arousal—especially in adult males (`sex = male`, `nearBorder = true`, `strangersSeen/Heard > 0`) and in concert with testosterone.
   - **HPA Potentiation:** Hypothalamic PVN AVP synergizes with CRH at the anterior pituitary to amplify ACTH/cortisol release during sustained threats.

### 3.3 Endogenous Opioids / β-Endorphin: Dunbar's Brain-Opioid Theory of Social Grooming

Robin Dunbar's **Brain-Opioid Theory of Social Attachment (BOTSA)** (Dunbar, 2010) explains how primates sustain complex, time-intensive social networks without continuous physical proximity:

- **Mechanism:** Rhythmic, gentle allogrooming activates unmyelinated **C-tactile (CT)** mechanoreceptive afferents, driving central release of **β-endorphin** (`beta_endorphin`, acting primarily on $\mu$-opioid receptors in the ventral striatum/NAc, amygdala, and PAG) (Keverne, Martensz & Tuite, 1989; Dunbar, 2010).
- **Empirical Primate Evidence:** Keverne, Martensz & Tuite (1989) showed that CSF β-endorphin rises sharply following social grooming in talapoin monkeys, whereas opioid receptor blockade (naloxone) increases grooming solicitation—indicating that primates actively seek grooming to restore endogenous opioid homeostasis.
- **Distinct from Dopamine ("Liking" vs. "Wanting"):** Aligning directly with Pillar 3 (`@plasticity-lit`), β-endorphin encodes the **consummatory hedonic calm, analgesia, and social-bond satisfaction ("liking")** of grooming and rest, whereas VTA dopamine encodes **incentive salience and RPE ("wanting")**.
- **Stress & Injury Modulation:** Elevated `beta_endorphin` directly blunts nociceptive distress from `injury`, dampens LC-NE and HPA cortisol reactivity, and stamps positive affiliative valence onto the groomed `Peer` entity in LadybugDB.

### 3.4 Social Buffering of the HPA Axis (Main Effects + Acute Buffering)

In wild chimpanzees at Budongo Forest, Wittig et al. (2016) tested whether close social bonds reduce urinary glucocorticoids only during crises (*social buffering hypothesis*) or continuously across daily life (*main effects hypothesis*). Crucially, **both effects operated**:

- **Acute Buffering:** During intense intergroup encounters and post-aggression periods, chimpanzees interacting with or accompanied by close bond partners showed markedly lower cortisol spikes than solitary or weakly bonded peers.
- **Everyday Main-Effect Micro-Management:** Even during routine resting and everyday grooming, the presence of bonded partners continuously lowered baseline urinary cortisol—acting as a daily physiological brake against Type 2 allostatic load (Wittig et al., 2016).
- **ChimpBench Mapping:** `allies` in current party (`partySize`, `Peer` bond weight) + grooming actions trigger `oxytocin` + `beta_endorphin`, which directly accelerate `cortisol_acute` decay and suppress basal HPA drift driven by `loneliness`.

---

## 4. Dominance Hierarchy, Status & Conflict Signaling

### 4.1 Testosterone (T): The Challenge Hypothesis & Status-Context Amplification

Testosterone (`testosterone`, timescale: `hours–days` reactivity atop sex/stage baseline) is the single most commonly mis-modeled hormone in computational agents. Biological fidelity requires four coupled rules:

1. **The Challenge Hypothesis (Wingfield et al., 1990; Muller & Wrangham, 2004):**
   - Baseline testosterone is sufficient for normal physiology; T rises *reactively* specifically during **social instability, rank challenges, territorial border contests, and competition over estrous females** (`swelling` present, `dominanceTerm` high, `nearBorder`).
   - Muller & Wrangham (2004) validated this directly in wild Kanyawara chimpanzees (*Pan troglodytes schweinfurthii*): male fecal/urinary testosterone correlated positively with dominance rank and aggression rates *specifically* when parous swollen females were present (mating competition), rather than indiscriminately across calm foraging days.
2. **Sapolsky's Status-Maintenance Amplification Nuance (Eisenegger et al., 2010; Sapolsky, 2017):**
   - Testosterone does **not** cause aggression; it **amplifies whatever behavior earns or protects social status in the current context**, primarily by enhancing amygdala/status-threat sensitivity and reducing orbitofrontal fear of social risk.
   - In Eisenegger et al. (2010, *Nature*), subjects given testosterone in the Ultimatum Game actually made *fairer, more generous* offers—because in that bargaining ecology, generosity and reputation protected social status (whereas subjects who *believed* they got T behaved selfishly via folk-myth expectancy).
   - **In ChimpBench:** High `testosterone` multiplies the gain on **status-relevant actions** conditioned on hierarchy context:
     - *Unstable challenge / direct rival threat:* amplifies display, coalitionary challenge, or border patrol (`arousal`).
     - *Stable alpha / alliance-building context:* can equally amplify high-status meat/fruit sharing, decisive intervention/policing, or strategic restraint that consolidates `allies`!
3. **The Winner/Loser Effect (Oyegbile & Marler, 2005):**
   - Winning an agonistic contest (`lastConflict.won = true`) triggers a transient post-victory surge in testosterone (and androgen receptor upregulation in reward/social nuclei), boosting confidence and future win probability independently of physical mass.
   - Losing a contest (`lastConflict.won = false`) suppresses testosterone while elevating cortisol, promoting adaptive submission/avoidance rather than suicidal re-escalation.
   - *Stability guard:* Winner-effect T surges must saturate logarithmically/asymptotically so repeated wins cannot cause runaway positive feedback.
4. **The Dual-Hormone Hypothesis (Mehta & Josephs, 2010):**
   - Testosterone and cortisol **interact multiplicatively**: high testosterone drives overt dominance-seeking and challenge behavior *only when cortisol is low*. When cortisol is elevated (e.g., acute fear or chronic subordination stress), glucocorticoids inhibit both the HPG axis (suppressing T synthesis) and downstream behavioral expression of T-driven dominance—diverting the animal toward caution or submissive avoidance:
     $$\text{dominance\_drive}_{\text{T}} \propto \text{testosterone} \cdot \big(1 - \kappa_C \cdot \text{cortisol\_acute}\big) \cdot \big(1 - \kappa_A \cdot \text{allostatic\_load}\big)$$

### 4.2 Serotonin (5-HT): Impulse Control, Behavioral Inhibition & Coalitionary Competence

Central serotonin (`serotonin`, originating from the dorsal and median **Raphe Nuclei** projecting to PFC, OFC, ACC, and amygdala) is frequently reduced to "mood," yet primate neurobiology highlights its core role in **behavioral inhibition, impulsive-aggression braking, and social-coalition competence**:

- **Low 5-HT $\rightarrow$ Impulsive Aggression & Reckless Risk-Taking (Mehlman et al., 1994):** In free-ranging male rhesus macaques (*Macaca mulatta*), low cerebrospinal fluid **5-HIAA** (the primary serotonin metabolite) did *not* predict high dominance rank; instead, it predicted **unprovoked, escalated impulsive aggression**, reckless physical risk-taking (excessive long-distance canopy leaps), poor social competence, earlier dispersal, and significantly higher mortality.
- **High 5-HT $\rightarrow$ Strategic Restraint & Dominance via Alliances (Raleigh et al., 1991):** In adult male vervet monkeys (*Chlorocebus pygerythrus*), pharmacologically elevating serotonergic tone enabled males to *acquire alpha dominance*—not by fighting more impulsively, but by exhibiting superior behavioral restraint, initiating affiliative grooming, and successfully recruiting female allies, whereas tryptophan depletion degraded social tact and prevented dominance acquisition.
- **ChimpBench Role:** `serotonin` acts as the **prefrontal impulse brake and temporal patience modulator**. High `serotonin` boosts `w_pfc`, suppresses reckless escalation against superior rivals (`rankOrder` / `isAlpha`) or high-risk hazards, and favors alliance-building grooming and patient foraging; depleted `serotonin` (exacerbated by chronic cortisol/allostatic load and sleep debt) lowers the escalation threshold into impulsive aggression or poorly calculated risk-taking.

### 4.3 Subordination Stress vs. Alpha Energetic Load (Non-Monotonic Hierarchy Stress)

Combining Sapolsky (2005, *Science*) and Gesquiere et al. (2011, *Science*), our ChimpBench signaling model must capture the **U-shaped / context-dependent relationship between dominance rank and cortisol**:

| Rank / Context Regime | Cortisol / HPA Profile | Primary Biological Driver | Empirical Source |
| :--- | :--- | :--- | :--- |
| **Stable Low-Rank Subordinate (Isolated)** | **High Basal Cortisol & Allostatic Load** | Unpredictable displacement, low control, lack of grooming outlets, high `dominanceTerm` + `loneliness`. | Sapolsky (1989, 2005); Sapolsky & Ray (1989) |
| **Stable Low-Rank Subordinate (Well-Bonded)** | **Moderate / Buffered Cortisol** | Grooming allies elevate `oxytocin` + `beta_endorphin`, continuously buffering HPA axis. | Wittig et al. (2016); Sapolsky (2005) |
| **Stable Beta / High-Mid Rank** | **Lowest Basal Cortisol** | High resource access & control *without* the extreme energetic/mating-guarding tax of #1 rank. | Gesquiere et al. (2011, *Science*) |
| **Alpha Male (`isAlpha = true`)** | **Elevated Energetic-Load Cortisol** | High metabolic expenditure, constant mate/coalition defense, frequent agonistic vigilance—especially during rank instability or swollen-female competition. | Gesquiere et al. (2011, *Science*); Muller & Wrangham (2004) |
| **Hierarchy Instability / Rank Turnover** | **High Cortisol in Top Contenders** | Loss of predictability & intense coalitionary uncertainty flip peak HPA load onto top-ranking challengers. | Sapolsky (2005, *Science*) |

### 4.4 Post-Conflict Reconciliation & Consolation

Wild chimpanzees do not leave post-conflict stress to decay passively; they deploy structured social repair mechanisms first documented by Frans de Waal & Angeline van Roosmalen (1979) and physiologically validated by Fraser, Stahl & Aureli (2008):

- **Reconciliation (Former Opponents):** Affiliative reunion (kiss, embrace, grooming) between former combatants shortly after an agonistic conflict (`recentAggression` / `lastConflict`). Restores relationship value, reduces renewed-attack probability, and restores `Peer` edge trust in LadybugDB.
- **Consolation (Third-Party Affiliation):** Unsolicited affiliative contact offered by a bystander (typically a valuable bond partner) to the *recipient* of aggression. Fraser, Stahl & Aureli (2008, *PNAS*) demonstrated that third-party consolation measurably reduces behavioral indicators of post-conflict stress (self-directed scratching and vigilance) in chimpanzees, functioning as an acute oxytocin/β-endorphin social-buffering trigger that accelerates HPA recovery and prevents acute conflict stress from consolidating into chronic `allostatic_load`.

---

## 5. Cross-System Couplings, Stability Brakes & Digital Analog Specification

### 5.1 Explicit Cross-Pillar Directed Couplings

To enable `@synthesizer` to assemble a unified, dynamically stable `bio_constellation_graph.json` across all three research pillars, every major edge between Pillar 2 (Stress/Social/Hierarchy) and Pillars 1 & 3 is specified with an explicit sign (`+` excitatory, `-` inhibitory, `~` nonlinear / inverted-U / context-gated):

#### A. Couplings with Pillar 1: Metabolic, Osmotic & Circadian (`@metabolic-lit`)
1. `cortisol_acute` $\xrightarrow{+}$ `blood_glucose` / `energy_mobilization` (`+`): Gluconeogenesis & glycogenolysis liberate immediate energy during acute threats; under chronic `allostatic_load`, induces peripheral **insulin resistance** (`allostatic_load` $\xrightarrow{-}$ `insulin_sensitivity`) (Sapolsky, 2004; McEwen, 1998).
2. `energy_deficit` (low `relReserve`) $\xrightarrow{+}$ `cortisol_acute` (`+`): Type 1 allostatic overload activates HPA axis to mobilize somatic reserves and heighten foraging urgency (McEwen & Wingfield, 2003).
3. `cortisol_acute` & `adrenaline_ne` $\xrightarrow{-}$ `melatonin` / `sleep_onset` (`-`): High stress/arousal suppresses pineal sleep transition and fragments overnight SWS/REM architecture (Sapolsky, 2004).
4. `sleep_debt` / `adenosine` $\xrightarrow{+}$ `cortisol_acute` (`+`) and $\xrightarrow{-}$ `pfc_control_gate` (`-`): Sleep deprivation elevates next-day basal HPA tone and erodes dlPFC executive control (reciprocal loop bounded by homeostatic adenosine sleep drive and GR feedback).
5. `orexin` $\xrightarrow{+}$ `adrenaline_ne` (`+`): Hypothalamic orexinergic neurons strongly excite Locus Coeruleus NE neurons, coupling metabolic/wake arousal with threat vigilance.
6. `water_deficit` (hyperosmolality) $\xrightarrow{+}$ `avp_osmotic` (`+`) $\xrightarrow{\sim}$ `cortisol_acute` (`+` weak synergy): Severe osmotic stress raises PVN AVP, modestly potentiating CRH-driven ACTH/cortisol release.

#### B. Couplings with Pillar 3: Plasticity, Memory, Analogy & Lifespan (`@plasticity-lit`)
1. `adrenaline_ne` $\times$ `cortisol_acute` $\xrightarrow{\sim}$ `bla_emotional_ltp` (inverted-U / synergistic `+` acute): Co-activation of BLA $\beta$-adrenergic receptors (NE) and glucocorticoid receptors (acute cortisol) drives potent **emotional synaptic tagging** and consolidation of threat/windfall `Episode` and `Place` hazard memories (Roozendaal, McEwen & Chattarji, 2009).
2. `allostatic_load` (chronic cortisol) $\xrightarrow{-}$ `bdnf` (`-`) and $\xrightarrow{-}$ `hippocampal_ltp` (`-`): Sustained glucocorticoids suppress hippocampal BDNF mRNA (Smith et al., 1995), shrink CA3/mPFC dendrites, and impair flexible `Schema`/`Analogy` updating while *hypertrophying* BLA (`allostatic_load` $\xrightarrow{+}$ `amygdala_threat_gate`, rigid fear traces).
3. `oxytocin` + `beta_endorphin` $\xrightarrow{+}$ `peer_bond_ltp` (`+`) and $\xrightarrow{-}$ `amygdala_fear_trace` (`-` in-group): Social grooming and reconciliation reinforce positive `Peer` edge weights and accelerate fear extinction with bonded allies (Huber et al., 2005; Dunbar, 2010; Crockford et al., 2013).
4. `serotonin` $\xrightarrow{+}$ `pfc_control_gate` (`+`) and $\xrightarrow{\sim}$ `reversal_plasticity` (`+`): Intact 5-HT supports prefrontal cognitive flexibility, patience, and adaptive behavioral inhibition during social/foraging reversals (Raleigh et al., 1991; Mehlman et al., 1994).
5. `lifespan_stage` modifiers (bridging to `@plasticity-lit`):
   - `juvenile`: high `oxytocin` attachment & maternal social buffering, low `testosterone`, high `bdnf`.
   - `adolescent`: surging `testosterone` + heightened amygdala/limbic reactivity with immature `pfc_control_gate` myelination (Sapolsky, 2017, Ch. 6).
   - `prime_adult`: full Challenge Hypothesis `testosterone` reactivity, dynamic `dominanceTerm` & `allostatic_load` gradients.
   - `lactating_mother`: elevated basal `oxytocin` (+ prolactin) boosting infant vigilance, social selectivity, and protective defensiveness.
   - `elder`: elevated baseline `allostatic_load`, slightly blunted GR negative feedback (Sapolsky, Krey & McEwen, 1986), lower `testosterone`, yet strong reliance on crystallized high-value `Peer` bonds (high social selectivity buffering HPA tone).

### 5.2 Homeostatic Stability & Anti-Runaway Negative Feedback Loops

To prevent runaway positive-feedback explosions in the coupled ODE/discrete-step simulator (explicitly audited by `@critic`), every excitatory stress or competition pathway is paired with a biologically grounded stabilizing brake:

| Potentially Unstable Loop | Biological Negative-Feedback Brake | Mathematical Stabilization Mechanism |
| :--- | :--- | :--- |
| **Threat $\rightarrow$ Cortisol $\rightarrow$ Amygdala $\rightarrow$ More Threat** | **Hippocampal/PVN GR Negative Feedback** (Sapolsky, Krey & McEwen, 1986) + **Social Buffering** (Wittig et al., 2016) | `cortisol_acute` drives self-inhibiting GR feedback $-\gamma_{\text{GR}} \cdot (1 - 0.45\,A) \cdot C$ (partially eroded, never zeroed, by `allostatic_load` $A$) plus ally-mediated OT/β-endorphin damping. |
| **LC-NE Panic Lock-in** | **Parasympathetic / Vagal Rebound** + rapid catecholamine clearance + **Oxytocin CeL $\to$ CeM inhibition** (Huber et al., 2005) | Fast exponential decay ($\tau_{1/2} \approx 5\text{–}15\text{ min}$) once `stimuli` clear; bounded logistic saturation in $[0,1]$. |
| **Winner Effect $\rightarrow$ Infinite Testosterone Escalation** | **HPG Axis Ceiling + Dual-Hormone Cortisol Brake** (Mehta & Josephs, 2010) + energetic cost (`relReserve` drop) | Soft upper bound $\propto (1 - T)$ on post-win T increments; high `cortisol_acute` or `energy_deficit` actively suppresses HPG T synthesis and behavioral gain. |
| **Sleep Debt $\leftrightarrow$ Cortisol Spiral** | **Homeostatic Adenosine Sleep Pressure** + dusk circadian melatonin rise (`@metabolic-lit`) | Overnight sleep consolidation (`consolidate_sleep()`) clears `sleep_debt` and applies nocturnal HPA reset, capping multi-day drift unless stressors persist chronically. |

---

### 5.3 Structured Digital Analog Table (Normalized `0.0–1.0` Signaling Layer)

All variable IDs below use clean `snake_case` aligned with ChimpBench's score-blind `BioDecisionMeta`, `BodyPercept`, and LadybugDB schema:

| Signal ID (`snake_case`) | Category | Baseline (Range `0–1`) | Half-Life / Sapolsky Timescale | Primary Triggers (ChimpBench Inputs) | Downstream Targets (`+` / `-` / `~`) | LadybugDB Memory Interface | Key Verified Citations |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `adrenaline_ne` | Neuromodulator / Catecholamine (SAM + LC-NE) | `0.20` (`0.05–1.0`) | `5–15 min` (`1s–min`) | Viper/predator `stimuli`, `strangersSeen/Heard`, `recentAggression`, `vigilanceDebt`, `orexin` (`+`), `injury` (`+`) | `amygdala_threat_gate` (`+`), `pfc_control_gate` (`~` inverted-U: optimal ~0.35, impairs >0.65), `bla_emotional_ltp` (`+`), `vigilance_drive` (`+`), `sleep_onset` (`-`) | Stamps high arousal synaptic tag on `Episode` & hazard weight on `Place` (`zoneKey`) | Aston-Jones & Cohen (2005); Arnsten (2009); Roozendaal et al. (2009); Crockford et al. (2012) |
| `cortisol_acute` | Steroid Hormone (HPA Axis) | `0.25` circadian-modulated (`0.10–1.0`) | `60–90 min` (`min–hr`) | Sustained threat, `dominanceTerm`, `lastConflict.won=false`, `energyDeficit` (Type 1), `sleepDebt`, `loneliness`, `nearBorder` | `blood_glucose` (`+`), `bla_emotional_ltp` (`~` inverted-U with NE), `pfc_control_gate` (`-` when high), `testosterone` (`-` HPG & Dual-Hormone brake), `allostatic_load` (`+` integrated), `sleep_onset` (`-`), self GR feedback (`-`) | Gates acute emotional encoding vs. retrieval interference on `Episode`; boosts fear `PolicyRule` priors | Sapolsky (2004, 2005); McEwen (1998); Roozendaal et al. (2009); Mehta & Josephs (2010) |
| `allostatic_load` | Chronic Endocrine / Structural State | `0.15` (`0.0–1.0`) | `3–14 days` (`wk–lifespan`) | Time-integral of unbuffered `cortisol_acute` > threshold (`0.55`), chronic `dominanceTerm`, prolonged `loneliness`, chronic `energyDeficit` / `injury`, `elder` stage | `bdnf` (`-`), `hippocampal_ltp` (`-`), `pfc_control_gate` (`-`), `amygdala_threat_gate` (`+` BLA hypertrophy), `cortisol_gr_feedback` (`-`), `insulin_sensitivity` (`-`), `serotonin` (`-`) | Impairs `Schema`/`Analogy` updating & consolidation; biases `PolicyRule` toward rigid defensive habits | McEwen (1998); McEwen & Wingfield (2003); Sapolsky, Krey & McEwen (1986); Smith et al. (1995) |
| `oxytocin` | Neuropeptide (PVN/SON) | `0.30` (`0.10–1.0`; elevated in `lactating`) | `20–60 min` (`s–hr`) | Grooming with bonded `Peer` (`allies`), food sharing, reconciliation/consolation, `lactating` care, **and** intergroup patrol anticipation (`nearBorder` + `partyAdultMales`) | **In-group (`~`):** `amygdala_threat_gate` (`-` via CeL GABA), `cortisol_acute` (`-` social buffering), `affiliation_drive` (`+`), `peer_bond_ltp` (`+`). **Out-group (`~`):** `coalition_defense_drive` (`+` parochial vigilance/defense) | Strengthens `Peer` bond/trust edge weights; gates in-group vs. out-group `Schema` classification | Huber et al. (2005); Kirsch et al. (2005); De Dreu et al. (2010); Crockford et al. (2013); Wittig et al. (2016); Samuni et al. (2017) |
| `avp_social` | Neuropeptide (Central V1aR Limbic) | `0.25` (`0.05–1.0`; sex-dimorphic) | `30–90 min` (`min–hr`) | Territorial `nearBorder`, `strangersSeen/Heard`, mate/coalition guarding (`swelling`), high `testosterone` (`+`), severe `waterDeficit` spillover (`+`) | `amygdala_threat_gate` (`+` direct CeM excitation), `territorial_vigilance_drive` (`+`), `cortisol_acute` (`+` CRH synergy), `social_recognition_ltp` (`+`) | Encodes territorial boundary hazard on `Place` & rival identity on `Peer` | Young & Wang (2004); Huber et al. (2005) |
| `beta_endorphin` | Endogenous Opioid Peptide ($\mu$-opioid) | `0.25` (`0.05–1.0`) | `30–60 min` (`min–hr`) | Social grooming received/given, consolation/reconciliation, physical touch with `allies`, intense physical exertion | `affiliation_drive` (`+` hedonic "liking" & bond satiety), `cortisol_acute` (`-` social buffering), `adrenaline_ne` (`-`), `injury_pain_signal` (`-` analgesia), `loneliness` (`-`) | Reinforces positive affective valence on `Peer` edges & calms post-conflict `Episode` tags | Keverne, Martensz & Tuite (1989); Dunbar (2010); Fraser, Stahl & Aureli (2008) |
| `testosterone` | Steroid Hormone (HPG Axis) | `0.35` male / `0.15` female (`0.05–1.0`) | `4–12 hr` (`hr–day`) | Rank challenges, `lastConflict.won=true` (`+` Winner Effect), `lastConflict.won=false` (`-` Loser Effect), estrous `swelling` competition, `nearBorder` patrol; suppressed by high `cortisol_acute` / `energyDeficit` (`-`) | **Context-gated (`~`):** `status_maintenance_drive` (`+` only when `cortisol_acute` low — Dual-Hormone), `avp_social` (`+`), `amygdala_threat_gate` (`+` status threat sensitivity); amplifies display in unstable contests OR generous policing/sharing in stable status ecologies | Updates self-efficacy / dominance trajectory across `Peer` rank edges & status `PolicyRule` priors | Wingfield et al. (1990); Muller & Wrangham (2004); Oyegbile & Marler (2005); Eisenegger et al. (2010); Mehta & Josephs (2010); Sapolsky (2017) |
| `serotonin` | Neuromodulator (Raphe Nuclei 5-HT) | `0.55` (`0.15–0.95`) | `1–6 hr` tonic / `s–min` phasic (`min–day`) | Stable social rank & `allies` (`+`), adequate `relReserve` (tryptophan/energy) (`+`), calm grooming (`+`); depleted by `allostatic_load` (`-`), `sleepDebt` (`-`), chronic `loneliness` (`-`) | `pfc_control_gate` (`+`), `impulsive_aggression_drive` (`-` behavioral brake), `coalition_building_drive` (`+` strategic patience), `risk_taking` (`-`) | Enables patient multi-step `Schema`/`Analogy` lookup over impulsive reflex `PolicyRule` triggers | Raleigh et al. (1991); Mehlman et al. (1994); Sapolsky (2017) |
| `pfc_control_gate` | Derived Circuit Gate (dlPFC / vmPFC / OFC) | `0.65` (`0.10–0.95`) | `1s–min` (`1s`) | `adrenaline_ne` (`~` inverted-U), `cortisol_acute` (`-` high), `allostatic_load` (`-`), `serotonin` (`+`), `sleepDebt` (`-`), `stage` (immature in `adolescent`) | `amygdala_threat_gate` (`-` top-down inhibition), `deliberative_graph_weight` (`+` weighting `Schema/Analogy` & long-horizon `Place` value) | Controls depth of hierarchical LadybugDB graph traversal (`Schema`/`Analogy` vs. cached habit) | Arnsten (2009); Sapolsky (2017) |
| `amygdala_threat_gate` | Derived Circuit Gate (BLA / CeA) | `0.25` (`0.05–0.95`) | `1s–min` (`1s`) | `adrenaline_ne` (`+`), `cortisol_acute` (`+`), `allostatic_load` (`+`), `avp_social` (`+`), `testosterone` (`~` status threat), `oxytocin` (`-` in-group), `pfc_control_gate` (`-`) | `fear_vigilance_drive` (`+`), `bla_emotional_ltp` (`+`), `habitual_escape_weight` (`+`) | Drives immediate high-priority retrieval of hazard `Place` & aggressive `Peer` `Episode` tags | Arnsten (2009); Huber et al. (2005); Roozendaal et al. (2009); Sapolsky (2017) |

---

## 6. Verified Academic References

1. **Arnsten, A. F. T. (2009).** Stress signalling pathways that impair prefrontal cortex structure and function. *Nature Reviews Neuroscience*, 10(6), 410–422.
2. **Aston-Jones, G., & Cohen, J. D. (2005).** An integrative theory of locus coeruleus-norepinephrine function: Adaptive gain and optimal performance. *Annual Review of Neuroscience*, 28, 403–450.
3. **Crockford, C., Wittig, R. M., Langergraber, K., Ziegler, T. E., Zuberbühler, K., & Deschner, T. (2013).** Urinary oxytocin and social bonding in related and unrelated wild chimpanzees. *Proceedings of the Royal Society B: Biological Sciences*, 280(1755), 20122765.
4. **Crockford, C., Wittig, R. M., Mundry, R., & Zuberbühler, K. (2012).** Wild chimpanzees inform ignorant group members of danger. *Current Biology*, 22(2), 142–146.
5. **De Dreu, C. K. W., Greer, L. L., Handgraaf, M. J. J., Shalvi, S., Van Kleef, G. A., Baas, M., Ten Velden, F. S., Van Dijk, E., & Feith, S. W. W. (2010).** The neuropeptide oxytocin regulates parochial altruism in intergroup conflict among humans. *Science*, 328(5984), 1408–1411.
6. **de Waal, F. B. M., & van Roosmalen, A. (1979).** Reconciliation and consolation among chimpanzees. *Behavioral Ecology and Sociobiology*, 5(1), 55–66.
7. **Dunbar, R. I. M. (2010).** The social role of touch in humans and primates: Behavioural function and neurobiological mechanisms. *Neuroscience & Biobehavioral Reviews*, 34(2), 260–268.
8. **Eisenegger, C., Naef, M., Snozzi, R., Heinrichs, M., & Fehr, E. (2010).** Prejudice and truth about the effect of testosterone on human bargaining behaviour. *Nature*, 463(7279), 356–359.
9. **Fraser, O. N., Stahl, D., & Aureli, F. (2008).** Stress reduction through consolation in chimpanzees. *Proceedings of the National Academy of Sciences (PNAS)*, 105(25), 8557–8562.
10. **Gesquiere, L. R., Learn, N. H., Simao, M. C. M., Onyango, P. O., Alberts, S. C., & Altmann, J. (2011).** Life at the top: Rank and stress in wild male baboons. *Science*, 333(6040), 357–360.
11. **Huber, D., Veinante, P., & Stoop, R. (2005).** Vasopressin and oxytocin excite distinct neuronal populations in the central amygdala. *Science*, 308(5719), 245–248.
12. **Keverne, E. B., Martensz, N. D., & Tuite, B. (1989).** Beta-endorphin concentrations in cerebrospinal fluid of monkeys are influenced by grooming relationships. *Psychoneuroendocrinology*, 14(1–2), 155–161.
13. **Kirsch, P., Esslinger, C., Chen, Q., Mier, D., Lis, S., Siddhanti, S., Gruppe, H., Mattay, V. S., Gallhofer, B., & Meyer-Lindenberg, A. (2005).** Oxytocin modulates neural circuitry for social cognition and fear in humans. *Journal of Neuroscience*, 25(49), 11489–11493.
14. **McEwen, B. S. (1998).** Protective and damaging effects of stress mediators. *New England Journal of Medicine*, 338(3), 171–179.
15. **McEwen, B. S., & Wingfield, J. C. (2003).** The concept of allostasis in biology and biomedicine. *Hormones and Behavior*, 43(1), 2–15.
16. **Mehlman, P. T., Higley, J. D., Faucher, I., Lilly, A. A., Taub, D. M., Vickers, J., Suomi, S. J., & Linnoila, M. (1994).** Low CSF 5-HIAA concentrations and severe aggression and impaired impulse control in nonhuman primates. *American Journal of Psychiatry*, 151(10), 1485–1491.
17. **Mehta, P. H., & Josephs, R. A. (2010).** Testosterone and cortisol jointly regulate dominance: Evidence for a dual-hormone hypothesis. *Hormones and Behavior*, 58(5), 898–906.
18. **Muller, M. N., & Wrangham, R. W. (2004).** Dominance, aggression and testosterone in wild chimpanzees: A test of the 'challenge hypothesis'. *Animal Behaviour*, 67(1), 113–123.
19. **Oyegbile, T. O., & Marler, C. A. (2005).** Winning fights elevates testosterone levels in California mice and enhances future ability to win fights. *Hormones and Behavior*, 48(3), 259–267.
20. **Raleigh, M. J., McGuire, M. T., Brammer, G. L., & Yuwiler, A. (1991).** Serotonergic mechanisms promote dominance acquisition in adult male vervet monkeys. *Brain Research*, 559(2), 181–190.
21. **Roozendaal, B., McEwen, B. S., & Chattarji, S. (2009).** Stress, memory and the amygdala. *Nature Reviews Neuroscience*, 10(6), 423–433.
22. **Samuni, L., Preis, A., Mundry, R., Deschner, T., Crockford, C., & Wittig, R. M. (2017).** Oxytocin reactivity during intergroup conflict in wild chimpanzees. *Proceedings of the National Academy of Sciences (PNAS)*, 114(2), 268–273.
23. **Sapolsky, R. M. (1989).** Hypercortisolism among socially subordinate wild baboons originates at the CNS level. *Archives of General Psychiatry*, 46(11), 1047–1051.
24. **Sapolsky, R. M. (2004).** *Why Zebras Don't Get Ulcers* (3rd ed.). New York: Henry Holt / Times Books.
25. **Sapolsky, R. M. (2005).** The influence of social hierarchy on primate health. *Science*, 308(5722), 648–652.
26. **Sapolsky, R. M. (2017).** *Behave: The Biology of Humans at Our Best and Worst*. New York: Penguin Press.
27. **Sapolsky, R. M., Krey, L. C., & McEwen, B. S. (1986).** The neuroendocrinology of stress and aging: The glucocorticoid cascade hypothesis. *Endocrine Reviews*, 7(3), 284–301.
28. **Sapolsky, R. M., & Ray, J. C. (1989).** Styles of dominance and their endocrine correlates among wild olive baboons (*Papio anubis*). *American Journal of Primatology*, 18(1), 1–13.
29. **Smith, M. A., Makino, S., Kvetnansky, R., & Post, R. M. (1995).** Stress and glucocorticoids affect the expression of brain-derived neurotrophic factor and neurotrophin-3 mRNAs in the hippocampus. *Journal of Neuroscience*, 15(3), 1768–1777.
30. **Wingfield, J. C., Hegner, R. E., Dufty, A. M., Jr., & Ball, G. F. (1990).** The "Challenge Hypothesis": Theoretical implications for patterns of testosterone secretion, mating systems, and breeding strategies. *The American Naturalist*, 136(6), 829–846.
31. **Wittig, R. M., Crockford, C., Weltring, A., Langergraber, K. E., Deschner, T., & Zuberbühler, K. (2016).** Social support reduces stress hormone levels in wild chimpanzees across stressful events and everyday affiliations. *Nature Communications*, 7, 13361.
32. **Young, L. J., & Wang, Z. (2004).** The neurobiology of pair bonding. *Nature Neuroscience*, 7(10), 1048–1054.
