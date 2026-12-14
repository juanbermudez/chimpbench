# Synaptic Plasticity, Neuromodulated Memory, Relational Analogy & Primate Lifespan Development

**Domain:** Pillar 3 Literature & Computational Specification — ChimpBench v11 Biological Signaling Emulator & Hierarchical LadybugDB Memory Graph  
**Scope:** Neuromodulated LTP/LTD, Synaptic Tagging & Capture, Complementary Learning Systems (CLS), Sleep-Dependent Consolidation, Relational Schemas & Structure-Mapping Analogies, Primate Lifespan Plasticity, and LadybugDB Graph Formulation  
**Score-Blindness Invariant:** Every learning, tagging, consolidation, and analogy rule defined below is strictly driven by subjective interoceptive/environmental signals (`BioDecisionMeta`, `BodyPercept`, `bioDelta.dDrive` and its decomposed biological deltas) and never reads simulator ground-truth scores (`candidate.score`), reasons, or held-out evaluation targets.

---

## Executive Summary

Wild chimpanzees (*Pan troglodytes*) do not learn from raw scalar rewards through uniform, static learning rates. Instead, mammalian memory formation is **multi-factor, neuromodulator-gated, state-dependent, sleep-consolidated, and lifespan-sculpted**:

1. **Dopamine is NOT pleasure**: Phasic midbrain dopamine encodes **Reward Prediction Errors (RPEs)** for associative updating (Schultz, Dayan, & Montague, 1997) and assigns **incentive salience ("wanting")** to predictive cues, distinct from $\mu$-opioid/$\beta$-endorphin hedonic impact ("liking") (Berridge & Robinson, 1998). In the striatum, dopamine exerts **dichotomous D1/D2 plasticity**: positive RPE bursts potentiate D1 "Go" pathways (LTP) while negative RPE dips disinhibit D2 "No-Go" pathways (No-Go LTP / Go LTD) (Frank, 2005; Shen et al., 2008).
2. **Arousal and stress gate what survives via an inverted-U**: Via **Synaptic Tagging and Capture (STC)** (Frey & Morris, 1997; Redondo & Morris, 2011), transient local synaptic tags capture cell-wide Plasticity-Related Proteins (PRPs, including BDNF) synthesized during dopaminergic novelty bursts (Lisman & Grace, 2005) or basolateral amygdala (BLA) norepinephrine + glucocorticoid co-activation (McGaugh, 2004). Moderate acute stress sharpens hippocampal encoding (Yerkes–Dodson inverted-U), whereas extreme or chronic stress (high allostatic load) **suppresses hippocampal LTP and BDNF while hyper-potentiating rigid amygdala fear traces** (Kim & Diamond, 2002; Diamond et al., 2007; Roozendaal, McEwen, & Chattarji, 2009).
3. **Sleep converts fragile episodes into relational analogies and renormalizes weights**: Under **Complementary Learning Systems (CLS)** (McClelland, McNaughton, & O'Reilly, 1995; Kumaran, Hassabis, & McClelland, 2016), waking high-acetylcholine (ACh) states favor fast episodic encoding (Hasselmo, 2006), whereas overnight Slow-Wave Sleep (low ACh/NE) drives hippocampal sharp-wave ripple replay (Wilson & McNaughton, 1994; Diekelmann & Born, 2010) to extract **neocortical relational schemas and structure-mapped analogies** (Tse et al., 2007; Gentner, 1983; Behrens et al., 2018; Whittington et al., 2020), followed by REM emotional depotentiation and **Synaptic Homeostasis (SHY)** global downscaling (Tononi & Cirelli, 2014).
4. **Plasticity and social strategy shift across the primate lifespan**: From high-BDNF maternal observational learning in juveniles (Lonsdorf, 2006) to adolescent limbic-over-PFC risk/exploration (Casey, Getz, & Galván, 2008; Sapolsky, 2017), prime-adult Challenge-Hypothesis status calibration (Muller & Wrangham, 2004), lactating maternal prolactin/oxytocin range restriction and protective vigilance (Murray et al., 2009; Rilling & Young, 2014; Bridges, 2015), and elder declines in BDNF/D2 alongside elevated cortisol (Bäckman et al., 2006; Tapia-Arancibia et al., 2008; Emery Thompson et al., 2020) compensated by crystallized schemas and **positive social selectivity** (Rosati et al., 2020).

---

## 1. Neuromodulated Synaptic Plasticity (LTP & LTD)

Long-term potentiation (LTP) and long-term depression (LTD) are not governed by Hebbian pre/post co-firing alone; they follow **three-factor (or multi-factor) neo-Hebbian rules** in which local synaptic activity is gated by global neuromodulators encoding prediction error, novelty, threat arousal, metabolic/hormonal state, and trophic capacity.

### 1.1 Dopamine: Prediction Error, Incentive Salience, Striatal D1/D2 Dichotomy & the Hippocampal–VTA Loop

A foundational error in naive bio-inspired agents is treating dopamine as a scalar "pleasure" or "happiness" signal. Modern primate and mammalian neuroscience distinguishes four distinct dopaminergic mechanisms that must be represented cleanly in ChimpBench:

1. **Phasic Reward Prediction Error (RPE) — Teaching Signal:**  
   Electrophysiological recordings in primates by **Schultz, Dayan, & Montague (1997, *Science*)** established that midbrain dopamine neurons in the ventral tegmental area (VTA) and substantia nigra pars compacta (SNc) do not fire for expected rewards; they encode a temporal-difference prediction error:
   $$\delta_t = r_t + \gamma V(s_{t+1}) - V(s_t)$$
   Unexpected positive outcomes (e.g., finding a ripe fig crown when `energyDeficit` is high) elicit phasic bursts ($\delta_t > 0$); fully predicted rewards elicit baseline firing ($\delta_t \approx 0$); omitted expected rewards (e.g., arriving at a historically productive tree and hitting an empty crown) elicit phasic pauses below tonic baseline ($\delta_t < 0$).

2. **Incentive Salience ("Wanting") vs. Hedonic Impact ("Liking"):**  
   **Berridge & Robinson (1998, *Brain Research Reviews*)** demonstrated that mesolimbic dopamine (VTA $\rightarrow$ nucleus accumbens [NAc]) is neither necessary nor sufficient for hedonic pleasure ("liking"). Instead, hedonic impact ("liking") is mediated by localized **$\mu$-opioid ($\beta$-endorphin) and endocannabinoid hedonic hotspots** in the NAc shell and ventral pallidum, whereas dopamine mediates **incentive salience ("wanting")**—transforming neutral sensory representations (`Place` trees, social cues, foraging targets) into motivationally magnetic goals that capture attention and invigorate approach effort. Critically, tonic/phasic incentive salience is dynamically gated by physiological need (e.g., ghrelin/hunger amplifying mesolimbic DA reactivity to food cues even before consumption).

3. **Dichotomous D1 ("Go") vs. D2 ("No-Go") Striatal Pathway Plasticity:**  
   In the dorsal and ventral striatum, cortico-striatal synapses onto medium spiny neurons (MSNs) bifurcate into two opposing pathways with opposite dopaminergic plasticity rules (**Frank, 2005, *Journal of Cognitive Neuroscience*; Shen, Flajolet, Greengard, & Surmeier, 2008, *Science***):
   - **Direct Pathway (Striatonigral, D1 receptors — "Go"):** Low-affinity D1 receptors respond preferentially to **phasic DA bursts** ($\delta_t > 0$). D1 activation couples via $G_{\text{olf}}/\text{cAMP}/\text{PKA}$ to facilitate NMDA-dependent **LTP** on active "Go" action representations (strengthening selection of actions that relieved a biological drive), while phasic DA dips ($\delta_t < 0$) allow eCB-dependent **LTD** on D1 synapses.
   - **Indirect Pathway (Striatopallidal, D2 receptors — "No-Go"):** High-affinity D2 receptors are tonically occupied at baseline DA, suppressing indirect-pathway excitability and promoting **LTD** during DA bursts. During **phasic DA dips/pauses** ($\delta_t < 0$, e.g., empty tree, social defeat, pain/injury), D2 receptors are vacated; disinhibition of adenosine $A_{2A}$ and NMDA signaling drives **LTP on "No-Go" synapses** (Shen et al., 2008; Frank, 2005), selectively strengthening behavioral inhibition/avoidance of the failed or costly action.
   - *ChimpBench implication:* Asymmetric avoidance learning (`lr_neg > lr_pos` in current `ladybug_memory.py`) emerges mechanistically from parallel D1-Go and D2-NoGo weights rather than a single signed scalar weight, allowing an agent to simultaneously retain *incentive wanting* for a resource while learning *No-Go inhibition* against a risky or depleted path.

4. **Hippocampal–VTA Novelty & Goal-Relevance Loop:**  
   **Lisman & Grace (2005, *Neuron*)** mapped a functional polysynaptic loop controlling entry of episodic memories into long-term storage:
   $$\text{Hippocampal CA1 (Novelty/Mismatch)} \rightarrow \text{Subiculum} \rightarrow \text{NAc} \xrightarrow{\text{disinhibit}} \text{Ventral Pallidum} \rightarrow \text{VTA (DA Burst)} \rightarrow \text{Hippocampus (D1/D5)}$$
   When a chimpanzee encounters an unexpected environmental mismatch (e.g., a familiar crown unexpectedly depleted, a novel fruiting tree, or a stranger/predator cue in a familiar sector), CA1 comparator novelty excites VTA dopamine projections back to the hippocampus. Hippocampal D1/D5 activation lowers the threshold for **late-phase LTP (L-LTP)** via cAMP/PKA/CREB-dependent protein synthesis, selectively gating novel and goal-relevant episodes into durable memory.

---

### 1.2 Emotional Tagging, Synaptic Tagging & Capture (STC), and the Inverted-U Stress Curve

Why does a brief, salient biological event (a viper strike, a rare ripe-fruit windfall, or a violent dominance clash) stabilize not only the event itself, but also the surrounding spatial route and social context encountered minutes before or after?

1. **Synaptic Tagging and Capture (STC):**  
   **Frey & Morris (1997, *Nature*)** and **Redondo & Morris (2011, *Nature Reviews Neuroscience*)** resolved how input-specific LTP can depend on cell-wide gene transcription and protein synthesis:
   - **Step 1 (Local Synaptic Tagging):** Weak-to-moderate synaptic activation during ordinary exploration sets a transient, synapse-specific **local tag** (mediated by CaMKII autophosphorylation and actin cytoskeleton remodeling) that supports **early-LTP (E-LTP)** lasting ~1–3 hours before decaying back to baseline.
   - **Step 2 (Global PRP Synthesis):** A strong neuromodulatory event—phasic VTA dopamine (D1/D5), Locus Coeruleus norepinephrine (LC-NE via $\beta$-adrenergic receptors), or BLA emotional arousal—triggers somatic/dendritic synthesis of **Plasticity-Related Proteins (PRPs)** (including PKM$\zeta$, Arc, and BDNF).
   - **Step 3 (Heterosynaptic Capture):** Any tagged synapse within the temporal capture window ($\sim \pm 1\text{–}2\text{ h}$ of PRP availability) captures PRPs, converting fragile E-LTP into durable **Late-LTP (L-LTP)** (termed *behavioral tagging* in intact animals; Redondo & Morris, 2011). In ChimpBench, this explains how a neutral travel segment (`Episode` linking a `Place` or `Peer`) occurring shortly before a viper encounter or fruit windfall is retroactively marked for overnight consolidation.

2. **Basolateral Amygdala (BLA) + Norepinephrine + Glucocorticoid (Cortisol) Co-Activation:**  
   **McGaugh (2004, *Annual Review of Neuroscience*)** established that the basolateral amygdala (BLA) is not the sole storage site of declarative memory, but a **master emotional gain modulator** projecting to hippocampus, striatum, and cortex. Crucially, **Roozendaal, McEwen, & Chattarji (2009, *Nature Reviews Neuroscience*)** demonstrated a strict **co-activation requirement**:
   - Peripheral epinephrine/adrenaline (via vagal afferents $\rightarrow$ NTS $\rightarrow$ LC) drives **LC-NE release** onto $\beta$-adrenoceptors in the BLA.
   - Adrenal glucocorticoids (**cortisol**) bind mineralocorticoid (MR, high-affinity) and glucocorticoid (GR, lower-affinity) receptors. **Cortisol enhances hippocampal/cortical memory consolidation ONLY when concurrent BLA $\beta$-adrenergic (NE) arousal is present**; without emotional arousal, glucocorticoids fail to boost consolidation (McGaugh, 2004; Roozendaal et al., 2009).

3. **Inverted-U (Yerkes–Dodson) Dose-Response & Acute vs. Chronic Stress Divergence:**  
   Synthesizing the classic **Yerkes & Dodson (1908)** arousal-performance law with cellular electrophysiology, **Kim & Diamond (2002, *Nature Reviews Neuroscience*)**, **Diamond et al. (2007, *Neural Plasticity*)**, and **Roozendaal, McEwen, & Chattarji (2009)** showed a critical regional bifurcation under stress:
   - **Moderate Acute Stress (Peak of Inverted-U):** Saturated MRs + moderate GR occupancy + phasic LC-NE trigger rapid hippocampal LTP facilitation ("temporal dynamics" early excitation phase; Diamond et al., 2007), sharpening declarative encoding of *where* a threat or windfall occurred.
   - **Extreme Acute Stress or Chronic Allostatic Load (Right Tail of Inverted-U):** Sustained GR overactivation suppresses NMDA-dependent **hippocampal LTP** (shifting hippocampal synapses toward **LTD**), causes CA3 apical dendritic retraction, downregulates hippocampal **BDNF**, and impairs prefrontal cortex (PFC) executive working memory and flexible retrieval.
   - **Opposing Amygdala Hyper-Plasticity:** Under the exact same chronic or extreme stress that shrinks hippocampal dendrites and blocks hippocampal LTP, **BLA principal neurons undergo dendritic hypertrophy and enhanced spinogenesis** (Roozendaal et al., 2009). Consequently, chronically stressed or subordinate chimpanzees do not simply "stop learning"—they suffer **impaired flexible spatial/contextual memory alongside rigid, over-generalized amygdala fear/avoidance traces**.

---

### 1.3 BDNF, Endocannabinoids (eCB), and Acetylcholine (ACh)

Three additional signaling systems complete the cellular control of LTP, LTD, extinction, and wake/sleep memory gating:

1. **BDNF (Brain-Derived Neurotrophic Factor — Structural Plasticity Gate & PRP):**  
   **Park & Poo (2013, *Nature Reviews Neuroscience*)** review how activity-dependent secretion of BDNF binding **TrkB receptors** acts as both a fast synaptic modulator (facilitating presynaptic glutamate release and postsynaptic NMDA opening) and a mandatory **structural L-LTP / PRP stabilizer** driving dendritic spine enlargement and protein synthesis. BDNF acts as a slow-timescale **meta-plasticity capacity ceiling** across the network:
   - *Boosted by:* aerobic/foraging activity, enriched novel exploration, social buffering, and juvenile developmental stage.
   - *Suppressed by:* chronic cortisol / allostatic load (Kim & Diamond, 2002; Roozendaal et al., 2009) and biological aging (Tapia-Arancibia et al., 2008, *Brain Research Reviews*).

2. **Endocannabinoids (eCB: 2-AG & Anandamide $\rightarrow$ Presynaptic CB1 — Retrograde LTD & Extinction):**  
   **Castillo, Younts, Chávez, & Hashimotodani (2012, *Neuron*)** detail how endocannabinoids (primarily 2-arachidonoylglycerol [2-AG] and anandamide [AEA]) are synthesized *on demand* in the postsynaptic membrane upon strong depolarization or group I mGluR activation and travel **retrogradely** across the synaptic cleft to bind presynaptic **CB1 receptors**, suppressing presynaptic neurotransmitter release and inducing **eCB-mediated LTD (eCB-LTD)** across corticostriatal, hippocampal, and amygdalar synapses.  
   Crucially, **Marsicano et al. (2002, *Nature*)** proved that CB1-mediated endocannabinoid signaling in the BLA is strictly required for **extinction of aversive/fear memories**: when a chimpanzee repeatedly visits a previously hazardous zone or interacts peacefully with a former rival without negative outcome, postsynaptic eCB release drives retrograde depression of fear-expression circuits (in concert with vmPFC/infralimbic inhibitory control; Quirk & Mueller, 2008). Without eCB-LTD, obsolete threat traces persist rigidly and block adaptive foraging or reconciliation.

3. **Acetylcholine (ACh — Basal Forebrain / Medial Septum Encoding vs. Consolidation Switch):**  
   **Hasselmo (2006, *Current Opinion in Neurobiology*)** formulated the cholinergic dynamics theory separating **online encoding** from **offline consolidation**:
   - **High ACh (Active Waking, Novelty, Focused Attention):** Muscarinic/nicotinic cholinergic tone in hippocampus (from medial septum) and neocortex (from nucleus basalis) selectively **suppresses intrinsic recurrent feedback synapses** (CA3$\rightarrow$CA3, CA1$\rightarrow$subiculum/cortex feedback) while sparing extrinsic sensory feedforward inputs (entorhinal cortex $\rightarrow$ DG/CA1) and enhancing local LTP. This prevents old memories from overwriting or interfering with incoming sensory data during active foraging or threat detection.
   - **Low ACh (Quiet Rest & Slow-Wave Sleep [SWS]):** Cholinergic tone drops precipitously, releasing CA3 recurrent autoassociative collaterals and hippocampal-to-neocortical projections from suppression. This flips network flow outward, permitting **hippocampal sharp-wave ripples (SWRs)** to drive neocortical systems consolidation.

---

## 2. From Raw Episodes to Hierarchical Memory, Schemas & Analogies

### 2.1 Complementary Learning Systems (CLS) & Rapid Schema Assimilation

**McClelland, McNaughton, & O'Reilly (1995, *Psychological Review*)** demonstrated why intelligent biological agents require two coupled memory systems rather than a single weight matrix:
- **Fast Hippocampal System (`Episode` layer):** Uses sparse, pattern-separated representations with high learning rates to capture single-trial conjunctions (*who, where, when, bio-state, outcome*) without catastrophic interference.
- **Slow Neocortical System (`Entity` $\rightarrow$ `Schema` $\rightarrow$ `PolicyRule` layers):** Uses distributed, overlapping representations with low learning rates trained via interleaved offline replay to extract stable statistical regularities across days and seasons.

**Tse et al. (2007, *Science*)** and the updated CLS synthesis by **Kumaran, Hassabis, & McClelland (2016, *Trends in Cognitive Sciences*)** added a crucial refinement: **schema-accelerated consolidation**. When an animal already possesses a coherent neocortical/mPFC **associative schema** (e.g., how seasonal fruit trees deplete and recover, or how coalition alliances constrain dominance challenges), new **schema-consistent** episodes bypass slow multi-week consolidation and assimilate rapidly (even in a single trial/night) into the cortical graph. Conversely, **schema-incongruent** surprises generate strong prediction error, recruiting the hippocampal–VTA loop (Lisman & Grace, 2005) to encode a distinct episodic trace until sufficient counter-evidence accumulates to split or revise the schema.

### 2.2 Cognitive Maps & Relational Graph Abstraction (Structure-Mapped Analogies)

How does a wild chimpanzee generalize past experience to a *brand-new* fruit tree or an unfamiliar peer without memorizing every entity from scratch?

1. **Factorized Relational Cognitive Maps:**  
   **Behrens et al. (2018, *Neuron*)** and **Whittington et al. (2020, *Cell*, Tolman–Eichenbaum Machine [TEM])** showed that the hippocampal–entorhinal formation organizes both spatial and non-spatial knowledge (such as social dominance hierarchies and resource dynamics) by **factorizing** abstract relational transition structure (entorhinal grid/structural representations) from entity-specific sensory identities (hippocampal conjunctions). Because structural transitions are decoupled from specific entity IDs, the brain can perform **zero-shot structural generalization** whenever a new entity occupies a familiar relational role.

2. **Structure-Mapping Theory of Analogy:**  
   **Gentner (1983, *Cognitive Science*)** formalized true analogy via **Structure-Mapping Theory**: analogical transfer is NOT driven by superficial attribute overlap (e.g., two trees sharing a name), but by mapping **systems of higher-order relations (systematicity)**—preserving causal and relational predicates from a familiar base to a novel target:
   - *Ecological Foraging Analogy (`depleted_seasonal_crown`):* `visited(Tree_A, hungry) ∧ outcome(empty_hit) → cooldown(18h) ∧ divert_forage` maps structurally onto a novel `Tree_B` on its first empty hit, immediately suppressing wasted return trips without needing multiple failures on `Tree_B`.
   - *Hazard Corridor Analogy (`ambush_hazard_corridor`):* `nearBorder ∧ small_party ∧ (stranger_cue ∨ viper_cue) → high_injury_risk → avoid_or_escape` transfers across spatial sectors sharing border/visibility relational features.
   - *Social Dominance Analogy (`volatile_high_rank_rival`):* `peer(higher_elo) ∧ conflict_losses > 0 ∧ high_male_arousal → contest_risk_high → appease_or_recruit_ally` generalizes across distinct dominant rivals.
   - *Reciprocal Buffering Analogy (`reciprocal_grooming_ally`):* `peer(groom_pos ≥ 2) ∧ d_stress < 0 → social_buffer_available → seek_groom_when_stressed` transfers across bonded allies.

### 2.3 Sleep-Dependent Systems Consolidation, SWR Replay & Synaptic Homeostasis

Overnight sleep in chimpanzees (dusk nest building $\rightarrow$ night sleep $\rightarrow$ dawn awakening) is an active multi-stage computational pipeline rather than passive downtime:

1. **Hippocampal Ensemble Replay (SWRs):**  
   **Wilson & McNaughton (1994, *Science*)** discovered that hippocampal place-cell ensembles co-active during waking exploration spontaneously **reactivate ("replay")** in time-compressed bursts during subsequent sleep sharp-wave ripples (SWRs). Replay is preferentially biased toward episodes tagged with high neuromodulatory salience (dopamine, BLA-NE arousal, high STC capture score).

2. **Dual-Stage SWS + REM Systems Consolidation (Diekelmann & Born, 2010, *Nature Reviews Neuroscience*):**
   - **Slow-Wave Sleep (SWS — early/mid night):** Characterized by **low ACh**, **low LC-NE**, and **low cortisol**. Neocortical slow oscillations ($<1\text{ Hz}$) synchronize thalamocortical sleep spindles ($12\text{–}15\text{ Hz}$) with hippocampal SWRs ($150\text{–}250\text{ Hz}$). This nested dialogue replays waking `Episode` traces outward to neocortical `Entity`, `Schema`, and `PolicyRule` representations—extracting statistical regularities, forming cross-entity analogies, and stabilizing consistent behavioral priors.
   - **REM Sleep (late night / pre-dawn):** Characterized by **high ACh**, **theta oscillations**, and **complete silence of LC-NE neurons**. REM supports local synaptic stabilization of newly integrated cortical schemas while **recalibrating emotional reactivity**—preserving declarative threat knowledge (e.g., *Sector X had a viper*) while progressively stripping raw acute autonomic panic from consolidated memories.

3. **Synaptic Homeostasis Hypothesis (SHY — Tononi & Cirelli, 2014, *Neuron*):**  
   Because waking learning produces net synaptic potentiation across cortical circuits, unrestricted LTP would rapidly saturate weights, exhaust metabolic ATP, and degrade signal-to-noise ratio. Under SHY, sleep executes **global proportional synaptic downscaling**: weak, noisy, un-tagged waking traces are pushed below threshold and pruned, while strongly tagged and SWR-replayed traces survive renormalization with **higher relative signal-to-noise contrast**. Computationally, SHY acts as the biological guarantee of **bounded weight stability** (preventing runaway positive feedback loops in `PolicyRule` and `Entity` weights!).

### 2.4 Social Learning, Dominance Rewiring, Reconsolidation vs. Extinction

1. **Reconsolidation vs. Extinction — Why Threat Memories Can Return:**
   - **Reconsolidation (Nader, Schafe, & Le Doux, 2000, *Nature*):** Retrieving a consolidated memory does not merely "read" a static record; when retrieval is accompanied by a prediction error, the trace re-enters a transient **labile state** requiring *de novo* protein synthesis (BDNF/PRP-dependent) in the amygdala/hippocampus to restabilize. This enables genuine updating of a `Peer` or `Place` model (e.g., a former rival who becomes an ally after coalition shifts).
   - **Fear Extinction (Quirk & Mueller, 2008, *Neuropsychopharmacology*; Marsicano et al., 2002, *Nature*):** Extinction of threat/fear is **NOT erasure** of the original BLA fear engram. Instead, repeated safe exposure creates a **new, context-dependent inhibitory memory** encoded in the ventromedial/infralimbic prefrontal cortex (vmPFC/IL) and mediated by **eCB-CB1 retrograde LTD** that suppresses BLA fear output. Because the original trace remains intact beneath vmPFC inhibition, **acute stress/cortisol (which impairs PFC top-down control) can trigger spontaneous recovery or renewal of dormant fear/avoidance**—a hallmark biological phenomenon we explicitly model in Section 4.

2. **Observational Social Learning & Conflict Trajectory Rewiring in Wild Chimpanzees:**
   - **Maternal & Social Scaffolding:** **Lonsdorf (2006, *Animal Cognition*)** showed that immature wild chimpanzees at Gombe acquire complex foraging skills (termite fishing) through prolonged observation of their mothers, with juvenile attention and motor refinement shaped by social proximity and high developmental plasticity. In ChimpBench, observing an ally or mother successfully feed or evade a threat provides a vicarious/observational episode update scaled by peer `trust` and juvenile plasticity.
   - **Dominance Trajectory Shifts & Reconciliation:** Following **Muller & Wrangham (2004, *Animal Behaviour*)**, male chimpanzee dominance dynamics follow the Challenge Hypothesis: status contests elevate testosterone and HPA arousal; winning reinforces assertive/status-maintaining policies via D1 Go LTP and transient testosterone elevation (winner effect), whereas losing triggers phasic DA dips + cortisol surges that drive D2 No-Go LTP on `contest` against that specific `Peer` (`Peer.threat` $\uparrow$) while potentiating `greet_or_appease` or coalition recruitment. Subsequent post-conflict reconciliation (`make_up`, grooming) elevates oxytocin + $\beta$-endorphin + eCBs, buffering cortisol and driving targeted extinction of acute conflict hostility while preserving accurate rank-relation knowledge.

---

## 3. Lifespan Plasticity & Developmental Hormonal Shifts in Primates

ChimpBench models individual chimpanzees across explicit life-history stages (`Chimp.stage` $\in \{\text{infant}, \text{juvenile}, \text{adolescent}, \text{adult}, \text{elder}\}$ plus reproductive flag `Chimp.lactating`). Below are the five neuroendocrine & plasticity regimes grounded in primate and comparative neuroscience:

### 3.1 Infancy & Juvenile (`juvenile` — encompassing `infant` & `juvenile`)
- **Neurobiology:** Peak **BDNF** expression, dense synaptogenesis, high dendritic spine turnover, and maximal hippocampal/cortical LTP ceiling (Park & Poo, 2013). Gonadal steroids (testosterone/estradiol) remain low; baseline HPA allostatic load is low when buffered by maternal proximity.
- **Learning & Social Profile:** Strong **oxytocin- and opioid-mediated maternal attachment** (Rilling & Young, 2014, *Science*) anchors the juvenile to its mother's foraging range and fuels high-gain **observational social learning** (Lonsdorf, 2006, *Animal Cognition*). Because cortical schemas are sparse, juveniles rely heavily on fast episodic encoding and maternal scaffolding, with low schema inertia (high flexibility, low crystallized prior strength).

### 3.2 Adolescence (`adolescent`)
- **Neurobiology (Dual-Systems Imbalance):** As synthesized in **Sapolsky (2017, *Behave*, Ch. 6: *"Adolescence; or, Dude, Where's My Frontal Cortex?"*)** and **Casey, Getz, & Galván (2008, *Developmental Review*)**, adolescence is defined by a developmental phase lag:
  - **Bottom-up limbic/reward circuits mature early and become hyper-reactive:** Surging gonadal hormones (pubertal testosterone/estradiol) sensitize ventral striatal dopaminergic reactivity and amygdala emotionality, amplifying incentive salience ("wanting"), novelty-seeking, and peer sensitivity.
  - **Top-down prefrontal control matures later:** Comparative neuroanatomy by **Miller et al. (2012, *PNAS*)** confirms that while chimpanzees complete neocortical myelination earlier than humans' uniquely protracted post-adolescent timeline, juvenile-to-adolescent chimpanzees still undergo substantial ongoing neocortical/association-cortex myelination and synaptic pruning through sexual maturity.
- **Behavioral & Plasticity Profile:** Elevated D1-Go gain relative to D2-NoGo and PFC inhibitory gating drives **higher exploration, peripheral/dispersal ranging, social status testing, and risk tolerance**—biologically adaptive for female natal dispersal and male peripheral dominance entry, at the cost of higher volatility under peer provocation or novelty.

### 3.3 Prime Adulthood (`prime_adult`)
- **Neurobiology:** Fully myelinated PFC–striatal–amygdala arbitration circuitry (Miller et al., 2012); stabilized, richly populated neocortical `Schema` library supporting rapid **Tse-style schema assimilation** (Tse et al., 2007); balanced D1/D2 striatal learning and moderate, homeostatically regulated BDNF.
- **Status & Endocrine Dynamics:** In adult males, testosterone operates strictly under the **Challenge Hypothesis** (**Muller & Wrangham, 2004, *Animal Behaviour***): baseline T is modest during calm periods and surges during status instability, rank challenges, or competition around maximally swollen females—amplifying status-maintaining effort (patrols, coalition defense, strategic displays) rather than indiscriminate aggression. Adult females cycle between cycling/receptive exploration and reproductive investment.

### 3.4 Lactating Mother (`lactating_mother` — `adult`/`elder` with `lactating == true`)
- **Neurobiology:** Parturition and suckling drive sustained **prolactin** and **oxytocin** elevation alongside estrogen/progesterone withdrawal remodeling of the medial preoptic area (MPOA), ventral striatum, and amygdala (**Rilling & Young, 2014, *Science*; Bridges, 2015, *Frontiers in Neuroendocrinology***).
- **Energetic & Behavioral Remodeling in Wild Chimpanzees:** Field energetics by **Murray, Lonsdorf, Eberly, & Pusey (2009, *Behavioral Ecology*)** demonstrate that lactating wild chimpanzees carry severe energetic burdens and respond by **reducing daily travel distance / shrinking core ranging area**, prioritizing high-energy-density fruit patches, increasing feeding efficiency, and avoiding high-cost intergroup or aggressive male contests.
- **Plasticity & Threat Gating:** Oxytocin + prolactin buffer basal HPA stress during safe maternal care while **sharpening selective maternal vigilance/amygdala sensitivity toward infant-endangering threats** (predators, vipers, infanticidal/stranger males), boosting threat-tagged LTP for hazardous zones and lowering exploration/novelty-seeking gain.

### 3.5 Senescence / Aging (`elder`)
- **Neurobiology of Primate Brain Aging:**
  - **Declining BDNF & Synaptic Plasticity:** Normal aging reduces BDNF expression and TrkB signaling in hippocampus and cortex, lowering *de novo* L-LTP capacity (**Tapia-Arancibia et al., 2008, *Brain Research Reviews***).
  - **Declining Dopaminergic D2/D1 Availability:** Aging produces progressive loss of striatal and extrastriatal dopamine D2 receptors (and reduced dopaminergic signal-to-noise), slowing rapid reversal learning and dampening raw novelty-driven exploration (**Bäckman et al., 2006, *Neuroscience & Biobehavioral Reviews***).
  - **Humanlike HPA Axis Aging in Wild Chimpanzees:** A 20-year longitudinal study at Kibale by **Emery Thompson et al. (2020, *PNAS*)** proved that aging wild chimpanzees exhibit **rising baseline urinary cortisol and blunted diurnal glucocorticoid slopes independent of social rank**, reflecting age-related HPA dysregulation and cumulative allostatic load.
- **Adaptive Compensation — Crystallized Schemas & Social Selectivity:** Crucially, aging wild chimpanzees do *not* exhibit chaotic cognitive collapse. Decades of accumulated experience yield **deep, high-confidence crystallized neocortical schemas** (`Schema` & `PolicyRule` stability). Moreover, **Rosati et al. (2020, *Science*, *"Social selectivity in aging wild chimpanzees"*)** demonstrated that aging wild chimpanzees spontaneously narrow their social networks toward **mutual, equitable, long-term affiliative partnerships (high-trust grooming allies)** while reducing agonistic encounters and one-sided social investments. Biologically, elders trade expensive, high-plasticity social/spatial exploration for **high-efficiency schema exploitation and targeted oxytocin/opioid social buffering**.

### 3.6 Primate Lifespan Parameter Modifiers (Normalized Specification for ChimpBench v11)

All multipliers are normalized relative to `prime_adult = 1.00` (baselines on `[0, 1]`):

| Lifespan Stage (`ChimpBench` mapping) | `bdnf_ceiling` (0–1) | `d1_go_gain` | `d2_nogo_gain` | `pfc_control_w` (vs. Amygdala) | `cortisol_base` (0–1) | `novelty_explore_gain` | `schema_inertia` (0–1) | `social_selectivity` (0–1) | `forage_range_scale` | Key Citations |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`juvenile`** (`infant`, `juvenile`) | `0.95` | `1.15` | `0.85` | `0.45` | `0.15` | `1.20` (maternal-bound) | `0.15` | `0.80` (mother-focused) | `0.65` | Park & Poo (2013); Lonsdorf (2006); Rilling & Young (2014) |
| **`adolescent`** (`adolescent`) | `0.85` | `1.35` | `0.80` | `0.55` | `0.22` | `1.45` | `0.30` | `0.35` (broad/peer-seeking) | `1.25` | Sapolsky (2017, Ch. 6); Casey et al. (2008); Miller et al. (2012) |
| **`prime_adult`** (`adult`, `!lactating`) | `0.70` | `1.00` | `1.00` | `0.85` | `0.25` | `1.00` | `0.65` | `0.55` | `1.00` | Muller & Wrangham (2004); Tse et al. (2007); Miller et al. (2012) |
| **`lactating_mother`** (`adult\|elder`, `lactating`) | `0.68` | `0.90` | `1.20` | `0.80` (threat-vigilant) | `0.28` (buffered when safe) | `0.55` | `0.72` | `0.75` (kin/safe allies) | `0.68` | Murray et al. (2009); Rilling & Young (2014); Bridges (2015) |
| **`elder`** (`elder`, `!lactating`) | `0.42` | `0.75` | `0.72` | `0.78` (schema-aided) | `0.48` (blunted diurnal) | `0.50` | `0.90` | `0.92` (mutual allies) | `0.78` | Rosati et al. (2020); Emery Thompson et al. (2020); Bäckman et al. (2006); Tapia-Arancibia et al. (2008) |

---

## 4. Mapping to the Hierarchical LadybugDB Memory & Analogy Graph

ChimpBench's existing `training/v2/ladybug_memory.py` maintains four node tables (`Place`, `Peer`, `Episode`, `PolicyRule`) and three edge types (`EP_PLACE`, `EP_PEER`, `EP_RULE`) with dawn `consolidate_sleep()`. Below is a biologically exact, mathematically bounded upgrade to a **4-tier neuromodulated hierarchy**:

$$\underbrace{\text{BioStateSnapshot}}_{\text{Working State (1s–min)}} \longrightarrow \underbrace{\text{Episode}}_{\text{Hippocampal Trace + Tag}} \longrightarrow \underbrace{\text{Entity (Place / Peer)}}_{\text{Episodic-Semantic Bridge}} \longrightarrow \underbrace{\text{Schema / Analogy}}_{\text{Neocortical Relational Map}} \longrightarrow \underbrace{\text{PolicyRule}}_{\text{Context + Bio-State Prior}}$$

### 4.1 Score-Blind Neuromodulatory Plasticity Equations

Let all normalized hormone/neuromodulator states lie strictly in $[0, 1]$ (except phasic RPE $\delta_t \in [-1, 1]$). Every quantity is derived solely from `BioDecisionMeta`, `BodyPercept`, and `bioDelta`:

#### (1) Score-Blind Dopaminergic RPE & Incentive Salience
Using Keramati & Gutkin drive reduction $\Delta D_t = \text{bioDelta.dDrive}$ (positive when biological drive deficit decreases, negative when deficit worsens) and the expected value $\hat{D}(c_t, a_t) = \text{PolicyRule.ema\_d\_drive}$:
$$\delta_t = \text{clip}\!\Big(k_{\text{rpe}} \cdot \big(\Delta D_t - \hat{D}(c_t, a_t)\big),\; -1,\; 1\Big)$$
- **Phasic DA signal:** $\text{DA}_{\text{burst}} = \max(0, \delta_t)$, $\;\text{DA}_{\text{dip}} = \max(0, -\delta_t)$.
- **Hippocampal–VTA Novelty signal (Lisman & Grace, 2005):**
  $$N_t = \text{clip}\!\Big( \mathbb{I}[\text{visits}=0]\cdot 0.6 + |\text{outcome} - \text{Place.reliability}| \cdot 0.7 + \mathbb{I}[\text{novel\_hazard}] \cdot 0.9,\; 0,\; 1\Big)$$
- **Incentive Salience ("Wanting", Berridge & Robinson, 1998):** Modulates candidate option vigor without altering hedonic outcome:
  $$I_{\text{want}}(a \mid s) = \text{DA}_{\text{tonic}} \cdot \text{gain}_{\text{D1}}(\text{stage}) \cdot \big(1 + \alpha_{\text{need}} \cdot \text{need}_{\text{matched}}(a, s)\big)$$
  *(where $\text{need}_{\text{matched}}$ links `hunger`/ghrelin to food options, `waterDeficit`/AVP to water, `loneliness` to grooming—distinct from post-action opioid/$\beta$-endorphin "liking" relief).*

#### (2) Inverted-U Stress Gating & Hippocampus vs. Amygdala Divergence
Let $C_{\text{acute}} \in [0, 1]$ be acute cortisol, $C_{\text{chron}} \in [0, 1]$ be chronic allostatic load (slow EMA of cortisol with $\tau \approx 72\text{ h}$), and $\text{NE} \in [0, 1]$ be LC-NE arousal (driven by `acute`, `stimuli`, threat cues).

- **Yerkes–Dodson Inverted-U Function** (peaks at moderate combined arousal $u^* = 0.45$, width $\sigma_u = 0.28$; Diamond et al., 2007; Roozendaal et al., 2009):
  $$u_t = \sqrt{\text{NE}_t \cdot C_{\text{acute}, t}}, \qquad f_{\text{invU}}(u_t) = 0.35 + 0.65 \cdot \exp\!\left(-\frac{(u_t - 0.45)^2}{2 \cdot 0.28^2}\right)$$
- **Chronic Stress Suppression of BDNF & Hippocampal LTP** (Kim & Diamond, 2002; Tapia-Arancibia et al., 2008):
  $$\text{BDNF}_{\text{eff}} = \text{bdnf\_ceiling}(\text{stage}) \cdot \big(1 - 0.55 \cdot C_{\text{chron}}\big) \cdot \big(0.75 + 0.25 \cdot \text{social\_buffer}\big)$$
- **Hippocampal / Declarative LTP Gate** (requires waking $\text{ACh}$ for encoding, $\text{BDNF}_{\text{eff}}$, and inverted-U acute arousal; impaired by extreme/chronic stress):
  $$G_{\text{hipp}}(t) = \text{ACh}_t \cdot \text{BDNF}_{\text{eff}} \cdot f_{\text{invU}}(u_t) \cdot \big(1 - 0.50 \cdot C_{\text{chron}}\big)$$
- **Amygdala / Threat Trace LTP Gate** (monotonically enhanced by BLA NE + Cortisol co-activation AND chronic stress hypertrophy; McGaugh, 2004; Roozendaal et al., 2009):
  $$G_{\text{amyg}}(t) = \text{clip}\!\Big(0.25 + 0.75 \cdot \text{NE}_t \cdot (0.4 + 0.6 \cdot C_{\text{acute}, t}) + 0.30 \cdot C_{\text{chron}},\; 0,\; 1.25\Big)$$

*Control stability check:* Both $G_{\text{hipp}} \in [0, 1]$ and $G_{\text{amyg}} \in [0, 1.25]$ are strictly bounded, preventing gradient or weight explosion under extreme stress while faithfully reproducing the hippocampal-vs-amygdala split.

#### (3) Synaptic Tagging & Capture (STC) Across Waking Episodes
When an `Episode` $e$ is written at time $t_e$ (during waking high-ACh encoding), it receives an initial local synaptic tag:
$$T_e(t_e) = \text{clip}\!\Big(0.20 + 0.50 \cdot |\Delta D_t| + 0.30 \cdot N_t,\; 0,\; 1\Big)$$
The tag decays exponentially with time constant $\tau_{\text{tag}} = 1.5\text{ h}$ (matching the 1–3 h biological STC window; Frey & Morris, 1997; Redondo & Morris, 2011):
$$T_e(t) = T_e(t_e) \cdot \exp\!\left(-\frac{t - t_e}{\tau_{\text{tag}}}\right)$$
Whenever a high-arousal or high-novelty event triggers global **PRP synthesis** at time $t_{\text{prp}}$:
$$P(t_{\text{prp}}) = \text{BDNF}_{\text{eff}} \cdot \text{clip}\!\Big(0.60 \cdot \text{DA}_{\text{burst}} + 0.50 \cdot N_t + 0.70 \cdot \text{NE}_t \cdot C_{\text{acute}, t},\; 0,\; 1\Big)$$
All recent waking episodes of that chimp within $|t_{\text{prp}} - t_e| \le 2.5\text{ h}$ capture PRPs, upgrading their `capture_score` (E-LTP $\rightarrow$ L-LTP survival probability):
$$\text{capture\_score}_e \leftarrow \text{clip}\!\Big(\text{capture\_score}_e + T_e(t_{\text{prp}}) \cdot P(t_{\text{prp}}),\; 0,\; 1\Big)$$
*Biological payoff:* Neutral travel/foraging episodes immediately preceding a viper ambush or ripe-fruit windfall are retroactively stabilized in LadybugDB and prioritized for overnight replay.

#### (4) Dichotomous D1 (Go) / D2 (No-Go) & eCB Extinction Weight Updates
Replace single signed `PolicyRule.weight` (or decompose it internally) into three bounded non-negative components: $w_{\text{go}} \in [0, 2]$ (D1 direct), $w_{\text{nogo}} \in [0, 2]$ (D2 indirect / threat avoidance), and $w_{\text{ext}} \in [0, 2]$ (vmPFC + eCB inhibitory extinction of No-Go/fear):

- **Positive RPE ($\delta_t > 0$) — D1 Go LTP + D2 No-Go LTD** (Frank, 2005; Shen et al., 2008):
  $$\Delta w_{\text{go}} = +\eta_{\text{D1}} \cdot \text{gain}_{\text{D1}}(\text{stage}) \cdot G_{\text{hipp}}(t) \cdot \delta_t \cdot \left(1 - \frac{w_{\text{go}}}{2}\right)$$
  $$\Delta w_{\text{nogo}} = -\eta_{\text{D2-ltd}} \cdot \delta_t \cdot w_{\text{nogo}}$$
- **Negative RPE ($\delta_t < 0$) or Threat — D2 No-Go LTP + D1 Go LTD** (Shen et al., 2008):
  $$\Delta w_{\text{nogo}} = +\eta_{\text{D2}} \cdot \text{gain}_{\text{D2}}(\text{stage}) \cdot G_{\text{amyg}}(t) \cdot |\delta_t| \cdot \left(1 - \frac{w_{\text{nogo}}}{2}\right)$$
  $$\Delta w_{\text{go}} = -\eta_{\text{D1-ltd}} \cdot |\delta_t| \cdot w_{\text{go}}$$
- **Safe Exposure / Reconciliation — eCB + vmPFC Extinction Learning** (Marsicano et al., 2002; Quirk & Mueller, 2008):  
  When an action or entity with existing $w_{\text{nogo}} > 0.2$ (or `Place.hazard_score` / `Peer.threat` $> 0.2$) is encountered *safely* (no injury, $\Delta D_t \ge 0$, low threat stimulus), endocannabinoid retrograde signaling ($\text{eCB}_t$) and PFC control build inhibitory extinction rather than erasing the original fear trace:
  $$\Delta w_{\text{ext}} = +\eta_{\text{ext}} \cdot \text{eCB}_t \cdot \text{PFC}_{\text{eff}}(t) \cdot (w_{\text{nogo}} - w_{\text{ext}})_+$$
- **Effective Net Policy Weight at Decision Time (PFC–Amygdala Arbitration):**  
  Let $\text{PFC}_{\text{eff}}(t) = \text{pfc\_control\_w}(\text{stage}) \cdot (1 - 0.55 \cdot \text{stress\_impairment}_t) \cdot (1 - 0.35 \cdot \text{sleepDebt}_t) \in [0.1, 1]$. Then:
  $$w_{\text{eff}}(t) = w_{\text{go}} - \max\!\Big(0,\; w_{\text{nogo}} - \text{PFC}_{\text{eff}}(t) \cdot w_{\text{ext}}\Big)$$
  *Biological fidelity:* Under calm states ($\text{PFC}_{\text{eff}}$ high), extinction $w_{\text{ext}}$ successfully suppresses obsolete fear ($w_{\text{nogo}}$). Under sudden acute stress or sleep deprivation ($\text{PFC}_{\text{eff}}$ drops), vmPFC inhibition loosens and **dormant threat avoidance naturally renews** (Quirk & Mueller, 2008)—without any ad-hoc code!

### 4.2 Hierarchical LadybugDB Schema Extension (`Schema` / Analogy Nodes)

To upgrade `training/v2/ladybug_memory.py` cleanly while maintaining backward compatibility with `Place`, `Peer`, `Episode`, and `PolicyRule`:

```cypher
-- New Layer-3 Neocortical Relational Schema / Analogy Table
CREATE NODE TABLE IF NOT EXISTS Schema(
    key STRING PRIMARY KEY,           -- e.g. "{chimp_id}:schema:depleted_seasonal_crown"
    chimp_id INT64,
    entity_type STRING,               -- "Place" | "Peer" | "Context"
    archetype STRING,                 -- e.g. "depleted_seasonal_crown", "reliable_forage_hub",
                                      -- "ambush_hazard_corridor", "volatile_high_rank_rival",
                                      -- "reciprocal_grooming_ally"
    rel_centroid STRING,              -- JSON normalized relational predicate vector phi_rel
    instance_count INT64,             -- number of distinct entities supporting this schema
    confidence DOUBLE,                -- [0, 1], rises across SWS replays & distinct instances
    preferred_action STRING,          -- abstracted action prior (e.g. "divert", "escape", "appease", "groom")
    w_go DOUBLE,                      -- [0, 2] consolidated Go weight
    w_nogo DOUBLE,                    -- [0, 2] consolidated No-Go weight
    updated_h DOUBLE
);

-- Relational Mapping Edges (Structure-Mapping Transfer)
CREATE REL TABLE IF NOT EXISTS INSTANCE_OF(FROM Place TO Schema, struct_sim DOUBLE, updated_h DOUBLE);
CREATE REL TABLE IF NOT EXISTS PEER_INSTANCE_OF(FROM Peer TO Schema, struct_sim DOUBLE, updated_h DOUBLE);
CREATE REL TABLE IF NOT EXISTS SCHEMA_RULE(FROM Schema TO PolicyRule, transfer_w DOUBLE);
```

*(And add lightweight neuromodulatory columns to `Episode`: `synaptic_tag DOUBLE`, `capture_score DOUBLE`, `da_rpe DOUBLE`, `ne_arousal DOUBLE`, `cortisol_acute DOUBLE`, `emotional_charge DOUBLE`; and to `PolicyRule`: `w_go DOUBLE`, `w_nogo DOUBLE`, `w_ext DOUBLE`.)*

#### Formal Structure-Mapping Analogy Transfer (Gentner, 1983; Whittington et al., 2020)
Each `Place` or `Peer` entity exposes a compact, entity-ID-invariant **relational predicate vector** $\boldsymbol{\phi}_{\text{rel}}(X) \in [0, 1]^d$:
- **Place relational vector:** $\boldsymbol{\phi}_{\text{rel}}(\text{Place}) = \big[\text{reliability},\; \frac{\text{empty\_hits}}{\text{visits}+1},\; \mathbb{I}(\text{empty\_recency} < 18\text{h}),\; \text{hazard\_score},\; \mathbb{I}(\text{nearBorder})\big]$
- **Peer relational vector:** $\boldsymbol{\phi}_{\text{rel}}(\text{Peer}) = \big[\text{trust},\; \text{threat},\; \frac{\text{conflict\_losses}}{\text{conflicts}+1},\; \frac{\text{groom\_pos}}{\text{interactions}+1},\; \text{rel\_rank\_higher}\big]$

When a chimpanzee evaluates an entity $X$ with low direct experience confidence $c_X = 1 - e^{-\text{visits}/3}$, it matches $\boldsymbol{\phi}_{\text{rel}}(X)$ against its consolidated `Schema` nodes via cosine/RBF structural similarity $\text{sim}_{\text{struct}}(X, S) \in [0, 1]$:
$$\psi_{\text{entity+analogy}}(a \mid X) = c_X \cdot \psi_{\text{direct}}(a \mid X) + (1 - c_X) \cdot \max_{S : \text{sim} > \theta} \Big( \text{sim}_{\text{struct}}(X, S) \cdot c_S \cdot \psi_{\text{schema}}(a \mid S) \Big)$$
- **Zero-shot & one-shot generalization:** On a novel tree's *first* empty visit, `empty_recency` activates `depleted_seasonal_crown` ($\text{sim}_{\text{struct}} > \theta$), immediately transferring avoidance/diversion priors learned across *other* depleted crowns. As direct visits to $X$ accumulate ($c_X \to 1$), entity-specific knowledge smoothly dominates!
- **Lifespan modulation:** Elders (`schema_inertia = 0.90`) weight high-confidence schemas heavily (crystallized wisdom), whereas juveniles (`schema_inertia = 0.15`) rely more on fresh episodic updates and maternal observation.

### 4.3 Overnight Sleep Consolidation Algorithm (`consolidate_sleep` v11)

Executed during night/dawn transition (when `ACh` drops and `sleepDebt` recovers):

1. **Stage 1 — SWS Prioritized Replay & Schema Extraction (Low ACh, Low NE; Diekelmann & Born, 2010; Wilson & McNaughton, 1994):**
   - Query unconsolidated `Episode` nodes ordered by **replay priority** $R_e = \text{capture\_score}_e \cdot (0.5 + 0.5 \cdot \text{salience}_e)$.
   - Replay top-$K$ episodes (scaled by sleep quality $q_{\text{sleep}} = 1 - \text{sleepDebt}_{\text{post}}$):
     - Aggregate consistent episode patterns into `Entity` (`Place`/`Peer`) and `PolicyRule` (`w_go`, `w_nogo`) weights.
     - **Schema Assimilation (Tse et al., 2007):** If an entity's relational vector matches an existing `Schema` with $\text{sim}_{\text{struct}} \ge 0.75$, assimilate the episode at **2.5$\times$ accelerated consolidation rate** and nudge the schema centroid; if $\ge 3$ distinct entities share a high-salience relational cluster unmatched by any schema, instantiate a new `Schema` node.
2. **Stage 2 — REM Emotional Depotentiation (High ACh, Silent NE; Diekelmann & Born, 2010):**
   - For consolidated threat episodes, preserve declarative `hazard_score` / `Schema` facts while attenuating raw acute emotional reactivity:
     $$\text{emotional\_charge}_e \leftarrow (1 - \eta_{\text{rem}} \cdot q_{\text{sleep}}) \cdot \text{emotional\_charge}_e \quad (\eta_{\text{rem}} \approx 0.35)$$
   - Prevents acute daytime scares from causing chronic panic while preserving rational spatial hazard avoidance.
3. **Stage 3 — Synaptic Homeostasis Downscaling & Pruning (SHY; Tononi & Cirelli, 2014):**
   - Apply global proportional multiplicative downscaling to all `PolicyRule` and non-crystallized `Entity` weights (modulated by `schema_inertia` so elders preserve core crystallized schemas):
     $$w \leftarrow \big(\rho_{\text{shy}} + (1 - \rho_{\text{shy}}) \cdot \text{schema\_inertia}(\text{stage}) \cdot c\big) \cdot w, \qquad \rho_{\text{shy}} = 0.90$$
   - Prune un-tagged, low-capture episodic noise (`capture_score < 0.15` and `salience < 0.15` older than 48 h) to keep the LadybugDB graph lean, fast, and high-SNR across multi-week simulations.

---

## 5. Cross-Pillar Signaling & Digital Analog Table

To align seamlessly with Pillar 1 (`01-metabolic-circadian.md`), Pillar 2 (`02-stress-social-sapolsky.md`), and the unified `bio_constellation_graph.json`, the table below specifies the exact plasticity-relevant signals, normalized ranges, timescales, score-blind ChimpBench triggers, and signed couplings (`+` excitatory, `-` inhibitory, `~` modulatory / inverted-U):

| Digital Signal (`id`) | Normalized Baseline (0–1) | Half-Life / Timescale | Primary Triggers (Score-Blind ChimpBench Inputs) | Downstream Targets (`+` / `-` / `~`) | Key Academic References |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **`dopamine_phasic`** (`da_rpe`, signed `[-1, 1]`) | `0.00` (burst/dip around tonic) | Seconds (`0.5–5 s`) | Unexpected `bioDelta.dDrive` mismatch (`dDrive - ema_d_drive`), novel `Place`/`Peer`/stimulus mismatch | `+` D1 Go LTP (`PolicyRule.w_go`); `-` D2 No-Go LTP (on burst); `+` D2 No-Go LTP (on dip); `+` Hippocampal PRP synthesis | Schultz et al. (1997); Frank (2005); Shen et al. (2008); Lisman & Grace (2005) |
| **`dopamine_tonic`** (`da_tonic`) | `0.45` (adolescent `0.62`, elder `0.32`) | Minutes–Hours (`0.5–2 h`) | `hunger`/ghrelin (`+`), novelty/exploration (`+`), `injury`/chronic stress (`-`), age (`-`) | `+` Incentive salience ("wanting") vigor; `+` Exploration drive; `~` D1/D2 gain balance | Berridge & Robinson (1998); Bäckman et al. (2006); Casey et al. (2008) |
| **`norepinephrine_lc`** (`ne_lc`) | `0.25` | Seconds–Minutes (`1–10 min`) | `stimuli` (viper/predator/stranger), `acute` arousal, `nearBorder`, `recentAggression`, orexin (`+`) | `+` BLA emotional tagging; `~` Inverted-U hippocampal LTP (w/ cortisol); `-` dlPFC deliberation at extreme levels; `-` SWS/REM silence | McGaugh (2004); Roozendaal et al. (2009); Diekelmann & Born (2010) |
| **`cortisol_acute`** (`cort_acute`) | `0.25` (diurnal peak dawn; elder `0.48`) | Minutes–Hours (`1–2 h`) | Sustained threat, `dominanceTerm`, `injury`, `energyDeficit`, `sleepDebt` (`+`); grooming/oxytocin (`-`) | `~` Inverted-U hippocampal LTP (requires BLA NE); `+` Amygdala fear LTP; `-` PFC extinction retrieval at high levels | McGaugh (2004); Diamond et al. (2007); Roozendaal et al. (2009); Emery Thompson et al. (2020) |
| **`cortisol_chronic`** (`allostatic_load`) | `0.15` (elder `0.45`) | Days–Weeks (`~72 h` EMA) | Prolonged elevated `cortisol_acute`, persistent subordination/isolation, chronic `sleepDebt` | `-` `bdnf` transcription; `-` Hippocampal LTP & flexible schemas; `+` Amygdala hypertrophy & rigid avoidance | Kim & Diamond (2002); Roozendaal et al. (2009); Emery Thompson et al. (2020) |
| **`acetylcholine`** (`ach`) | `0.65` awake / `0.10` SWS / `0.75` REM | Seconds–Minutes (`wake/sleep switch`) | Active waking/novelty (`+`), REM sleep (`+`), SWS (`-`) | `+` Feedforward episodic encoding (`Episode`); `-` Recurrent replay during waking; low ACh gates SWS consolidation | Hasselmo (2006); Diekelmann & Born (2010) |
| **`bdnf`** (`bdnf`) | `0.70` (juvenile `0.95`, elder `0.42`) | Hours–Days (`12–48 h`) | Lifespan `stage` ceiling, active foraging/enrichment (`+`), social buffering (`+`), `cortisol_chronic` (`-`) | `+` Global PRP pool (STC capture); `+` L-LTP & Schema formation capacity; `+` Reconsolidation updating | Park & Poo (2013); Tapia-Arancibia et al. (2008); Redondo & Morris (2011) |
| **`endocannabinoid`** (`ecb`) | `0.30` | Seconds–Minutes (`1–15 min`) | Safe re-exposure to former threat, post-conflict `make_up`/grooming, postsynaptic depolarization | `+` Retrograde eCB-LTD; `+` BLA fear extinction (`w_ext`); `-` HPA/amygdala over-reactivity | Marsicano et al. (2002); Castillo et al. (2012); Quirk & Mueller (2008) |
| **`beta_endorphin`** (`opioid`) | `0.35` | Minutes (`15–45 min`) | Social grooming (`groom_pos`), ripe-fruit consumption, play, reconciliation (`make_up`) | `+` Hedonic "liking" (distinct from DA "wanting"); `-` Pain/`injury` distress; `-` `cortisol_acute` (social buffering) | Berridge & Robinson (1998) |
| **`prolactin`** (`prl`) | `0.15` (lactating mother `0.85`) | Hours–Days | `lactating == true`, infant nursing/proximity | `+` Maternal care & protective threat vigilance; `-` Foraging range & risky exploration; `-` Non-threat HPA reactivity | Rilling & Young (2014); Bridges (2015); Murray et al. (2009) |

### Key Cross-Pillar Interfaces for Team Alignment (`@metabolic-lit`, `@social-stress-lit`, `@synthesizer`)
- **Metabolic $\rightarrow$ Plasticity:** `ghrelin` / `energyDeficit` boosts `dopamine_tonic` incentive salience for food cues; `orexin` sustains waking `acetylcholine` & `norepinephrine_lc`; `sleepDebt` / `adenosine` impairs `PFC_eff`, lowers sleep consolidation quality $q_{\text{sleep}}$, and drives `cortisol_acute` upward.
- **Social/Stress $\rightarrow$ Plasticity:** `grooming` / `oxytocin` + `beta_endorphin` buffer `cortisol_acute` (protecting `bdnf` and hippocampal LTP from right-tail Yerkes–Dodson collapse) and synergize with `endocannabinoid` (`ecb`) to accelerate extinction of outdated peer threats; `testosterone` (Challenge Hypothesis) modulates adolescent/adult D1 status-reward gain (`d1_go_gain`) during dominance contests rather than causing blind aggression.
- **Plasticity $\rightarrow$ Behavior & Homeostasis:** Overnight SWS + REM + SHY consolidation rewrites `Entity`, `Schema`, and `PolicyRule` priors, allowing elders to maintain high foraging and social efficiency despite lower `bdnf` and `dopamine_tonic` via crystallized schemas and Rosati-style social selectivity.

---

## 6. Verified Academic References

1. Bäckman, L., Nyberg, L., Lindenberger, U., Li, S.-C., & Farde, L. (2006). The correlative triad among aging, dopamine, and cognition: Current status and future prospects. *Neuroscience & Biobehavioral Reviews*, 30(6), 791–807.
2. Behrens, T. E. J., Muller, T. H., Whittington, J. C. R., Mark, S., Baram, A. B., Stachenfeld, K. L., & Kurth-Nelson, Z. (2018). What Is a Cognitive Map? Organizing Knowledge for Flexible Behavior. *Neuron*, 100(2), 490–509.
3. Berridge, K. C., & Robinson, T. E. (1998). What is the role of dopamine in reward: Hedonic impact, reward learning, or incentive salience? *Brain Research Reviews*, 28(3), 309–369.
4. Bridges, R. S. (2015). Neuroendocrine regulation of maternal behavior. *Frontiers in Neuroendocrinology*, 36, 178–196.
5. Casey, B. J., Getz, S., & Galván, A. (2008). The adolescent brain. *Developmental Review*, 28(1), 62–77.
6. Castillo, P. E., Younts, T. J., Chávez, A. E., & Hashimotodani, Y. (2012). Endocannabinoid signaling and synaptic function. *Neuron*, 76(1), 70–81.
7. Diamond, D. M., Campbell, A. M., Park, C. R., Halonen, J., & Zoladz, P. R. (2007). The temporal dynamics model of emotional memory processing: A synthesis on the neurobiological basis of stress-induced amnesia, flashbulb and traumatic memories, and the Yerkes-Dodson law. *Neural Plasticity*, 2007, 60803.
8. Diekelmann, S., & Born, J. (2010). The memory function of sleep. *Nature Reviews Neuroscience*, 11(2), 114–126.
9. Emery Thompson, M., Fox, S. A., Berghänel, A., Sabbi, K. H., Phillips-Garcia, S., Enigk, D. K., Otali, E., Machanda, Z. P., Wrangham, R. W., & Muller, M. N. (2020). Wild chimpanzees exhibit humanlike aging of glucocorticoid regulation. *Proceedings of the National Academy of Sciences (PNAS)*, 117(15), 8424–8430.
10. Frank, M. J. (2005). Dynamic dopamine modulation in the basal ganglia: A neurocomputational account of cognitive deficits in medicated and nonmedicated Parkinsonism. *Journal of Cognitive Neuroscience*, 17(1), 51–72.
11. Frey, U., & Morris, R. G. M. (1997). Synaptic tagging and long-term potentiation. *Nature*, 385(6616), 533–536.
12. Gentner, D. (1983). Structure-mapping: A theoretical framework for analogy. *Cognitive Science*, 7(2), 155–170.
13. Hasselmo, M. E. (2006). The role of acetylcholine in learning and memory. *Current Opinion in Neurobiology*, 16(6), 710–715.
14. Kim, J. J., & Diamond, D. M. (2002). The stressed hippocampus, synaptic plasticity and lost memories. *Nature Reviews Neuroscience*, 3(6), 453–462.
15. Kumaran, D., Hassabis, D., & McClelland, J. L. (2016). What learning systems do intelligent agents need? Complementary learning systems theory updated. *Trends in Cognitive Sciences*, 20(7), 512–534.
16. Lisman, J. E., & Grace, A. A. (2005). The hippocampal-VTA loop: Controlling the entry of information into long-term memory. *Neuron*, 46(5), 703–713.
17. Lonsdorf, E. V. (2006). What is the role of mothers in the acquisition of termite-fishing behaviors in wild chimpanzees (*Pan troglodytes schweinfurthii*)? *Animal Cognition*, 9(1), 36–46.
18. Marsicano, G., Wotjak, C. T., Azad, S. C., Bisogno, T., Rammes, G., Cascio, M. G., Hermann, H., Tang, J., Hofmann, C., Zieglgänsberger, W., Di Marzo, V., & Lutz, B. (2002). The endogenous cannabinoid system controls extinction of aversive memories. *Nature*, 418(6897), 530–534.
19. McClelland, J. L., McNaughton, B. L., & O'Reilly, R. C. (1995). Why there are complementary learning systems in the hippocampus and neocortex: Insights from the successes and failures of connectionist models of learning and memory. *Psychological Review*, 102(3), 419–457.
20. McGaugh, J. L. (2004). The amygdala modulates the consolidation of memories of emotionally arousing experiences. *Annual Review of Neuroscience*, 27, 1–28.
21. Miller, D. J., Duka, T., Stimpson, C. D., Schapiro, S. J., Baze, W. B., McArthur, M. J., Fobbs, A. J., Sousa, A. M. M., Sestan, N., Wildman, D. E., Lipovich, L., Kuzawa, C. W., Hof, P. R., & Sherwood, C. E. (2012). Prolonged myelination in human neocortical evolution. *Proceedings of the National Academy of Sciences (PNAS)*, 109(41), 16480–16485.
22. Muller, M. N., & Wrangham, R. W. (2004). Dominance, aggression and testosterone in wild chimpanzees: A test of the 'challenge hypothesis'. *Animal Behaviour*, 67(1), 113–123.
23. Murray, C. M., Lonsdorf, E. V., Eberly, L. E., & Pusey, A. E. (2009). Reproductive energetics in free-living female chimpanzees (*Pan troglodytes schweinfurthii*). *Behavioral Ecology*, 20(6), 1211–1216.
24. Nader, K., Schafe, G. E., & Le Doux, J. E. (2000). Fear memories require protein synthesis in the amygdala for reconsolidation after retrieval. *Nature*, 406(6797), 722–726.
25. Park, H., & Poo, M. M. (2013). Neurotrophin regulation of neural circuit development and function. *Nature Reviews Neuroscience*, 14(1), 7–23.
26. Quirk, G. J., & Mueller, D. (2008). Neural mechanisms of extinction learning and retrieval. *Neuropsychopharmacology*, 33(1), 56–72.
27. Redondo, R. L., & Morris, R. G. M. (2011). Making memories last: The synaptic tagging and capture hypothesis. *Nature Reviews Neuroscience*, 12(1), 17–30.
28. Rilling, J. K., & Young, L. J. (2014). The biology of mammalian parenting and its effect on offspring social development. *Science*, 345(6198), 771–776.
29. Roozendaal, B., McEwen, B. S., & Chattarji, S. (2009). Stress, memory and the amygdala. *Nature Reviews Neuroscience*, 10(6), 423–433.
30. Rosati, A. G., Hagberg, L., Enigk, D. K., Otali, E., Emery Thompson, M., Muller, M. N., Wrangham, R. W., & Machanda, Z. P. (2020). Social selectivity in aging wild chimpanzees. *Science*, 370(6515), 473–476.
31. Sapolsky, R. M. (2017). *Behave: The Biology of Humans at Our Best and Worst* (Ch. 6: "Adolescence; or, Dude, Where's My Frontal Cortex?"). Penguin Press.
32. Schultz, W., Dayan, P., & Montague, P. R. (1997). A neural substrate of prediction and reward. *Science*, 275(5306), 1593–1599.
33. Shen, W., Flajolet, M., Greengard, P., & Surmeier, D. J. (2008). Dichotomous dopaminergic control of striatal synaptic plasticity. *Science*, 321(5890), 848–851.
34. Tapia-Arancibia, L., Aliaga, E., Silhol, M., & Arancibia, S. (2008). New insights into brain BDNF function in normal aging and Alzheimer disease. *Brain Research Reviews*, 59(1), 201–220.
35. Tononi, G., & Cirelli, C. (2014). Sleep and the price of plasticity: From synaptic and cellular homeostasis to memory consolidation and integration. *Neuron*, 81(1), 12–34.
36. Tse, D., Langston, R. F., Kakeyama, M., Bethus, I., Spooner, P. A., Wood, E. R., Witter, M. P., & Morris, R. G. M. (2007). Schemas and memory consolidation. *Science*, 316(5821), 76–82.
37. Whittington, J. C. R., Muller, T. H., Mark, S., Chen, G., Barry, C., Burgess, N., & Behrens, T. E. J. (2020). The Tolman-Eichenbaum Machine: Unifying space and relational memory through generalization in the hippocampal formation. *Cell*, 183(5), 1249–1263.e23.
38. Wilson, M. A., & McNaughton, B. L. (1994). Reactivation of hippocampal ensemble memories during sleep. *Science*, 265(5172), 676–679.
39. Yerkes, R. M., & Dodson, J. D. (1908). The relation of strength of stimulus to rapidity of habit-formation. *Journal of Comparative Neurology and Psychology*, 18(5), 459–482.
