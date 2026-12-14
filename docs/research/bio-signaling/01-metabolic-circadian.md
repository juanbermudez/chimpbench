# Pillar 1: Metabolic, Osmotic & Circadian Neuroendocrinology for ChimpBench

**Author Role:** Metabolic, Osmotic & Circadian Neuroendocrinology Researcher (`metabolic-lit`)  
**Target System:** ChimpBench v11 Biologically Grounded Digital Signaling Emulator & Hierarchical LadybugDB Memory Graph (*Pan troglodytes* wild ecological simulation)  
**Score-Blindness Invariant:** Every digital analog in this specification is driven strictly by conserved interoceptive states, physiological deltas (`BioDeltaMeta`), circadian/environmental percepts, and factual action outcomes (`bio-meta.ts` / `BodyPercept`). No signal reads `candidate.score`, `candidate.reason`, or held-out evaluation targets.

---

## 1. Energy & Foraging Homeostasis

Wild chimpanzees (*Pan troglodytes*) navigate a spatiotemporally patchy rainforest and woodland-savanna landscape where caloric intake, digestive gut volume, and travel expenditure must be continuously balanced across timescales spanning seconds (sensory food detection), minutes (meal termination and glycemic buffering), hours (preprandial hunger cycles), and days-to-weeks (adipose reserve tracking).

### 1.1 Peripheral Glycemic, Gut-Brain & Adiposity Axes

Energy balance is regulated by three nested peripheral signaling tiers that converge on the brainstem (nucleus of the solitary tract, **NTS**) and mediobasal hypothalamus (arcuate nucleus, **ARC**) (Schwartz et al., 2000; Morton et al., 2006):

1. **Blood Glucose, Insulin & Glucagon (Fast Glycemic Counter-Regulation — Minutes):**
   - **Blood Glucose (`blood_glucose`)** is the immediate circulating metabolic fuel (~4.5–5.5 mmol/L fasting baseline; spikes postprandially following ripe-fruit sugar absorption).
   - **Insulin (`insulin`)**, secreted by pancreatic $\beta$-cells in response to rising blood glucose and gut incretins (GLP-1), promotes peripheral glucose uptake, hepatic glycogenesis, and lipogenesis while simultaneously crossing the blood-brain barrier via receptor-mediated transport to act as a central catabolic/anorexigenic signal in the ARC (inhibiting NPY/AgRP neurons, activating POMC neurons; Schwartz et al., 2000). Plasma half-life is ~3–5 min. In wild chimpanzees, urinary **C-peptide** (co-secreted equimolarly with insulin) reliably tracks seasonal fruit availability, body condition, and individual energy balance (Emery Thompson et al., 2009).
   - **Glucagon (`glucagon`)**, secreted by pancreatic $\alpha$-cells when blood glucose drops or sympathetic catecholamines surge, counter-regulates insulin by stimulating hepatic glycogenolysis and gluconeogenesis to defend euglycemia during prolonged foraging bouts or overnight fasts (Unger & Cherrington, 2012). Plasma half-life is ~3–6 min.

2. **Short-Term Meal Termination & Gut Satiety Signals (Minutes):**
   - **Cholecystokinin (`cck`)**, released by duodenal and jejunal enteroendocrine I-cells upon arrival of dietary lipids and proteins (and synergizing with gastric mechanoreceptor stretch), binds CCK-A (CCK1) receptors on vagal afferents projecting to the NTS, triggering rapid meal termination (Gibbs, Young & Smith, 1973a, 1973b). Native plasma half-life is ~1–4 min, making CCK an acute within-meal brake.
   - **Glucagon-Like Peptide-1 (`glp1`)**, secreted by distal ileal/colonic enteroendocrine L-cells (and synthesized centrally by PPG neurons in the NTS), acts both as a glucose-dependent incretin (amplifying insulin while suppressing glucagon) and as a potent satiety and gastric-emptying brake via vagal afferents and hypothalamic GLP-1R signaling (Drucker, 2018). Native plasma half-life is ~2–3 min due to rapid DPP-4 cleavage, though central NTS GLP-1 signaling sustains postprandial satiety over tens of minutes.

3. **Meal Initiation & Multi-Day Energy Reserve Signals (Minutes to Days):**
   - **Ghrelin (`ghrelin`)**, an acylated 28-amino-acid peptide secreted predominantly by gastric oxyntic X/A-like cells when the stomach is empty, is the sole known circulating peripheral orexigenic hormone (Kojima et al., 1999). Plasma ghrelin exhibits sharp **preprandial surges** that initiate foraging and meal onset, followed by rapid postprandial suppression proportional to ingested calories (Cummings et al., 2001). Active acyl-ghrelin has a plasma half-life of ~10–15 min (total ghrelin ~30 min), with behavioral hunger drive operating over tens of minutes to hours.
   - **Leptin (`leptin`)**, encoded by the *ob* gene and secreted by white adipose tissue in proportion to stored fat mass (and modulated by multi-day fasting/refeeding energy flux), provides the slow tonic baseline of systemic energy sufficiency (Zhang et al., 1994; Morton et al., 2006). Although its molecular renal clearance half-life in plasma is ~25–90 min, its **functional homeostatic timescale** is **hours to days** because adipocyte expression tracks cumulative energy reserves (`relReserve`). Low leptin disinhibits hunger circuits, suppresses energy-expensive processes (reproduction/immunity), and amplifies the sensitivity to acute ghrelin surges.

### 1.2 Central Hypothalamic Integrators: Arcuate NPY/AgRP vs. POMC/CART & LHA Orexin

Peripheral metabolic hormones converge onto two antagonistic neuronal populations in the hypothalamic **arcuate nucleus (ARC)**, which sits adjacent to the leaky median eminence (Schwartz et al., 2000; Morton et al., 2006; Sternson & Eiselt, 2017):

- **NPY/AgRP Neurons (`agrp_npy` — Orexigenic / Negative-Valence Foraging Drive):**
  - Co-express Neuropeptide Y (NPY), Agouti-Related Peptide (AgRP, an endogenous inverse agonist at melanocortin MC3R/MC4R receptors), and GABA.
  - **Excited by:** Ghrelin (`+`), hypoglycemia / falling blood glucose (`+`).
  - **Inhibited by:** Leptin (`-`), Insulin (`-`), CCK/GLP-1 via NTS (`-`), and **rapidly by sensory detection of food (`-`)**.
  - **Feedforward Sensory Reset (Crucial Modeling Nuance):** Using in vivo fiber photometry, Chen et al. (2015) demonstrated that mere visual and olfactory detection of palatable food rapidly suppresses AgRP neurons and activates POMC neurons *before* a single calorie is consumed, scaled by food energy density and prior nutritional deficit. Thus, AgRP activity primarily encodes a negative-valence **foraging/food-seeking drive** (relieved once food is located), whereas post-ingestive gut/nutrient feedback (CCK, GLP-1, glucose) locks in sustained satiety (Chen et al., 2015; Sternson & Eiselt, 2017). In ChimpBench, sighting a ripe fruit crown (`cropKcal > 0`, `seenH` fresh) should produce an anticipatory dip in `agrp_npy` search urgency while shifting motivation toward consummatory approach.

- **POMC/CART Neurons (`pomc_cart` — Anorexigenic / Satiety & Energy Expenditure):**
  - Co-express Pro-opiomelanocortin (cleaved to $\alpha$-MSH, an agonist at paraventricular MC4R) and Cocaine- and Amphetamine-Regulated Transcript (CART).
  - **Excited by:** Leptin (`+`), Insulin (`+`), blood glucose (`+`), GLP-1/CCK via NTS (`+`), and sensory food presence.
  - **Inhibited by:** Direct local GABAergic projections from NPY/AgRP neurons (`-`).
  - **Downstream effect:** Suppresses feeding drive via PVN MC4R and increases autonomic thermogenesis/activity capacity when energy reserves are replete (Morton et al., 2006).

- **Orexin / Hypocretin Neurons (`orexin`, Lateral Hypothalamic Area [LHA]):**
  - Act as the master transducer coupling **metabolic need to wakeful arousal and foraging motivation** (Yamanaka et al., 2003; Sakurai, 2007).
  - **Excited by:** Ghrelin (`+`), falling extracellular glucose (`+`), NPY/AgRP disinhibition (`+`), and circadian SCN wake signals (`+`).
  - **Inhibited by:** Leptin (`-`), elevated glucose (`-`), and sleep-promoting adenosine A1 / VLPO GABA inputs (`-`).
  - Fasting elevates orexin firing so a hungry chimpanzee stays alert, mobilized, and motivated to travel across patches rather than falling asleep (Yamanaka et al., 2003).

### 1.3 Wild Chimpanzee Nutritional Ecology: Ripe-Fruit Energy Density & Gut-Ceiling Physiology

A biologically faithful chimpanzee emulator cannot treat all calories as interchangeable. Wild *Pan troglodytes* are **ripe-fruit specialists** whose diets typically comprise 60–80% ripe fleshy fruit by volume whenever available (Wrangham, 1977; Conklin-Brittain et al., 1998).

- **Preferred vs. Fallback Foods (Wrangham Framework):**
  - **Preferred foods** (ripe tropical drupes and figs) deliver high concentrations of easily digested non-structural carbohydrates (simple sugars) and moderate lipids, yielding rapid glycemic replenishment (`blood_glucose` $\uparrow$, `insulin` $\uparrow$, positive `relReserve` flux) per unit gut volume (Wrangham, 1977; Emery Thompson et al., 2009).
  - **Fallback foods (FBFs)** — operationally defined by Marshall & Wrangham (2007) as resources whose consumption correlates inversely with preferred-food abundance — include **terrestrial herbaceous vegetation (THV)** piths, mature fibrous leaves, and bark (Wrangham et al., 1991; Conklin-Brittain et al., 1998; Wrangham, 2009). While abundant as "filler" or "staple" FBFs during seasonal fruit scarcity, they contain high structural cell-wall fiber (neutral detergent fiber, NDF) and low metabolizable energy density.

- **Hindgut Fermentation & the Gut-Ceiling Constraint:**
  - Unlike foregut-fermenting colobine monkeys, chimpanzees possess a simple acid stomach coupled with a capacious **hindgut (cecum and colon)** that relies on microbial fermentation of plant fiber (Milton & Demment, 1988; Lambert, 1998).
  - Experimental digestion trials demonstrate that increasing dietary fiber accelerates gut passage (reducing mean transit time) and depresses overall digestibility (Milton & Demment, 1988). Because raw fibrous fallback foods occupy large physical volume per kilocalorie, chimpanzees rapidly hit a **mechanical gut ceiling** (`gutFill` $\to 1.0$, `hindFill` elevated in ChimpBench `bio-meta.ts` / `BodyPercept`).
  - **Endocrine Consequence of the Gut Ceiling:** When foraging on low-density fallback foods, gastric/intestinal distension activates vagal stretch afferents and `cck`/`glp1` satiety brakes (forcing temporary feeding cessation), *even while* `blood_glucose` remains modest and `relReserve` / `leptin` decline over days! This produces the signature ecological tension of wild chimpanzees: high `gutFill` temporarily suppresses acute eating while low `leptin` and rebound `ghrelin` drive wide-ranging search for higher-density fruit patches or fission into smaller foraging parties (Wrangham et al., 1991; Marshall & Wrangham, 2007).

### 1.4 Homeostatic Reinforcement Learning Link (Keramati & Gutkin, 2014)

Keramati & Gutkin (2014, *eLife*) formally unified physiological homeostasis and reinforcement learning (Homeostatic RL, **HRL**), proving that primary reward can be derived directly from distance reduction in multi-dimensional internal physiological space without hand-tuned external reward hacks:

- Define the organism's internal physiological state vector $\mathbf{H}_t = (H_{1,t}, \dots, H_{N,t})$ (e.g., energy reserve/glucose, hydration/osmolality, sleep homeostasis, core thermal state) and its homeostatic setpoint $\mathbf{H}^*$.
- The **homeostatic drive function** is the $L_{n,m}$ distance from setpoint:
  $$D(\mathbf{H}_t) = \left( \sum_{i=1}^{N} w_i \, |H_i^* - H_{i,t}|^n \right)^{1/m}$$
- Any action outcome shifting internal state from $\mathbf{H}_t$ to $\mathbf{H}_{t+1}$ generates an intrinsic **drive-reduction reward**:
  $$r(\mathbf{H}_t, a_t, \mathbf{H}_{t+1}) = D(\mathbf{H}_t) - D(\mathbf{H}_{t+1})$$
- **Key Emergent Properties Derived by Keramati & Gutkin (2014):**
  1. **State-Dependent Marginal Value (Alliesthesia):** When $n > m \ge 1$ (convex drive surface), the *same* ripe-fruit caloric gain produces a dramatically larger reward $r_t$ when `relReserve` is low (`ghrelin` high, `leptin` low) than when nearly sated, and becomes **aversive** past setpoint (overshoot/gut-ceiling penalty).
  2. **Anticipatory Pre-Absorptive Credit Assignment:** Because systemic glucose absorption and osmotic equilibration lag ingestion by 15–45 min, fast sensory/oropharyngeal cues (AgRP sensory drop, Chen et al., 2015; MnPO-SFO thirst quenching, Zimmerman et al., 2016) provide immediate predicted state shifts $\hat{\mathbf{H}}_{t+1}$ so dopaminergic RPE can assign credit accurately to the action just taken.
  3. **Direct ChimpBench Mapping:** ChimpBench's `bio-meta.ts` already implements the exact score-blind substrate of Keramati & Gutkin's equation: `bioDelta.dDrive = prev.drive - curr.drive`, decomposed into `dEnergy`, `dWater`, `dSleep`, and `dThermal`. Our v11 hormone constellation modulates the *effective weights* $w_i$ and *incentive-salience gain* over these homeostatic axes rather than replacing conserved physiological deltas.

---

## 2. Osmotic & Hydration Homeostasis

Maintaining extracellular fluid osmolality (~285–295 mOsm/kg) and blood volume is tightly coupled to thermoregulation, foraging diet, and circadian timing.

### 2.1 Osmoreception (SFO / OVLT) & Endocrine Effectors (AVP, Angiotensin II, Aldosterone)

- **Plasma Osmolality (`plasma_osmolality`):** Rises with insensible evaporative water loss (accelerated sharply by ambient heat/exertion, `thermalDebt > 0`), low-moisture diets, and urine/fecal losses. Even a 1–2% rise in plasma osmolality triggers measurable thirst and antidiuresis (Bourque, 2008).
- **Circumventricular Osmosensors (`sfo_ovlt`):** The **Subfornical Organ (SFO)** and **Organum Vasculosum of the Lamina Terminalis (OVLT)** lie along the anterior wall of the third ventricle outside the blood-brain barrier. Intrinsic osmoreceptor neurons express mechanosensitive channels ($\Delta$N-TRPV1) that depolarize upon cell shrinkage caused by hypertonic plasma, directly encoding cellular dehydration (Bourque, 2008). Signals from SFO and OVLT integrate in the **Median Preoptic Nucleus (MnPO)** to drive conscious thirst motivation (via negative reinforcement; Leib et al., 2017) and autonomic water conservation.
- **Arginine Vasopressin / Antidiuretic Hormone (`avp_osmotic`):**
  - Magnocellular neurons of the supraoptic (SON) and paraventricular (PVN) hypothalamic nuclei receive excitatory input from SFO/OVLT and release **AVP** from the posterior pituitary into systemic circulation (plasma $t_{1/2} \approx 10\text{–}20\text{ min}$; Bourque, 2008).
  - **Renal action:** Binds renal collecting-duct V2 receptors to insert aquaporin-2 water channels, concentrating urine and curbing free-water loss (`waterDeficit` drift rate slows).
  - *(Cross-Pillar Namespace Alignment with `@social-stress-lit`: Systemic magnocellular `avp_osmotic` governs renal V2 water conservation and vascular tone, distinct from Pillar 2's central V1aR `avp_social` [BNST/MeA/CeM social-territorial signaling]. Note also two specialized hypothalamic AVP bridges: SCN $\to$ OVLT V1a anticipatory dusk thirst [Gizowski et al., 2016] and parvocellular PVN AVP $\to$ pituitary V1b ACTH synergy under severe osmotic stress.)*
- **Renin-Angiotensin-Aldosterone System (RAAS — Hypovolemic Thirst & Volume Defense):**
  - When extracellular fluid volume or renal perfusion drops (e.g., severe dehydration, heat stress, or blood loss from injury), renal juxtaglomerular cells release renin, generating **Angiotensin II (`angiotensin_ii`)** (plasma $t_{1/2} \approx 15\text{–}30\text{ s}$; local tissue effect ~15–30 min). Angiotensin II binds AT1 receptors directly in the fenestrated SFO and OVLT to vigorously stimulate thirst, sodium appetite, AVP secretion, and vasoconstriction (Fitzsimons, 1998).
  - Angiotensin II stimulates the adrenal zona glomerulosa to secrete **Aldosterone (`aldosterone`)** (plasma $t_{1/2} \approx 15\text{–}20\text{ min}$; genomic mineralocorticoid receptor action over **1–4 hours**), increasing renal distal-tubule $\text{Na}^+$ and water retention to slowly restore extracellular volume (Fitzsimons, 1998).

### 2.2 Anticipatory Thirst Quenching & Pre-Sleep Drinking

A classic paradox in hydration physiology is that animals stop drinking within **seconds to minutes**, long before ingested water is absorbed across the gut to lower systemic plasma osmolality (~15–30 min later). Two complementary neural discoveries resolve this and provide essential damping for ChimpBench's hydration emulator:

1. **Oropharyngeal & Visceral Feedforward Quenching (Zimmerman et al., 2016, 2019; Augustine et al., 2018):**
   - **Zimmerman et al. (2016, *Nature*)** showed via deep-brain calcium imaging that SFO thirst neurons do not merely measure blood osmolality — they integrate rapid **oropharyngeal sensory signals** (swallowing, oral cooling/moisture) during drinking and eating to *predict* future hydration shifts, resetting SFO firing within seconds of liquid intake and elevating SFO activity during dry food consumption (*prandial thirst*).
   - **Augustine et al. (2018, *Nature*)** mapped the causal circuit: liquid gulping rapidly activates inhibitory GABAergic **MnPO GLP1R+** neurons, which directly suppress SFO thirst-driving neurons within seconds; ablating this inhibitory gate produces uncontrolled overdrinking (polydipsia).
   - **Zimmerman et al. (2019, *Nature*)** demonstrated a second, slower **gut-to-brain osmolality check** (over minutes) via vagal/splanchnic afferents: if ingested fluid is hypertonic (e.g., salty or low-water food), SFO inhibition reverses so thirst returns; if hypotonic (water or high-moisture fruit), SFO suppression is sustained.
   - **Digital Analog Rule:** Drinking (`action == 'drink'`) must immediately apply a fast inhibitory pulse (`~1–5 min`) to `sfo_ovlt` thirst drive (preventing repetitive compulsive drinking loops in ChimpBench), followed by true systemic `plasma_osmolality` equilibration over ~15–30 min.

2. **Circadian Anticipatory Thirst Prior to Sleep (Gizowski, Zaelzer & Bourque, 2016):**
   - **Gizowski, Zaelzer & Bourque (2016, *Nature*)** revealed that during the late active period (dusk), the **SCN** master clock activates vasopressinergic projections directly to the **OVLT** (via postsynaptic V1a receptors), exciting thirst neurons *before* any systemic dehydration occurs. This feedforward pre-sleep drinking surge buffers the organism against overnight fasting and evaporative water loss.

### 2.3 Fruit-Water Coupling in Wild Primates & Chimpanzees

Comparative isotope studies by **Pontzer et al. (2021, *Current Biology*)** demonstrate that humans evolved a "water-saving" physiology consuming 30–50% less daily water than great apes (chimpanzees, bonobos, gorillas, orangutans) at equivalent body size and energy expenditure. Chimpanzees maintain a **high-throughput water economy** tightly linked to frugivory:

- **Dietary Preformed Water:** Ripe tropical fruit pulp is typically ~70–85% water by mass; consuming several kilograms of ripe fruit per day often satisfies a chimpanzee's entire daily fluid budget without requiring visits to streams or pools (Wrangham, 1977; Pontzer et al., 2021).
- **Dry-Season & Savanna-Woodland Stress:** When preferred fleshy fruits decline or ambient heat climbs (as in dry-season or savanna-woodland habitats like Fongoli, Senegal), chimpanzees face **coupled energetic, thermal, and osmotic stress** — reflected in elevated urinary creatinine/specific gravity and glucocorticoids — compelling active travel to free-standing waterholes or leaf-sponge extraction from tree hollows (Wessling et al., 2018a, 2018b).
- **ChimpBench Mapping:** Foraging on ripe fruit (`action == 'eat'` on fruit crowns) must couple caloric intake (`dEnergy > 0`) with proportional preformed water absorption (`dWater > 0`, dampening `plasma_osmolality` and `avp`), whereas dry/fibrous fallback foods (`gutFill` $\uparrow$ with low moisture) and high `thermalDebt` (`heat > 0`) accelerate `plasma_osmolality` and `sfo_ovlt` thirst drive (activating prandial thirst; Zimmerman et al., 2016).

---

## 3. Circadian & Sleep Homeostasis (Two-Process Model)

Diurnal primates compress foraging, social politics, and predator vigilance into ~12 hours of tropical daylight and consolidate neural, metabolic, and immune repair into ~9–12 hours of nocturnal arboreal sleep.

### 3.1 Borbély's Two-Process Model: Process C (SCN & Melatonin) × Process S (Adenosine)

Alexander Borbély's **Two-Process Model** (Borbély, 1982; reappraised in Borbély, Daan, Wirz-Justice & Deboer, 2016) formalizes sleep propensity as the interaction of two continuously coupled oscillators:

1. **Process C — Circadian Pacemaker (`scn_clock` & `melatonin`):**
   - **Photoentrainment:** Blue-wavelength daylight (~480 nm) excites **intrinsically photosensitive retinal ganglion cells (ipRGCs)** expressing melanopsin (Berson, Dunn & Takao, 2002, *Science*), which project via the retinohypothalamic tract (RHT) to entrain the **Suprachiasmatic Nucleus (SCN)** of the anterior hypothalamus (Reppert & Weaver, 2002, *Nature*).
   - **Circadian Wake Drive:** The SCN drives a ~24 h rhythm of wake-promoting output (via subparaventricular zone [sPVZ] and dorsomedial hypothalamus [DMH] to LHA orexin and arousal nuclei) that rises across the day and peaks in late afternoon to offset mounting sleep pressure, before falling sharply at dusk (Saper, Scammell & Lu, 2005; Borbély et al., 2016). The SCN also synchronizes peripheral hepatic/pancreatic metabolic clocks (Borbély et al., 2016).
   - **Pineal Melatonin (`melatonin`):** Controlled by a multisynaptic SCN $\to$ PVN $\to$ superior cervical ganglion (SCG) $\to$ pineal pathway. Bright daylight **acutely suppresses** melatonin secretion within minutes (Lewy et al., 1980, *Science*). At dusk, falling irradiance lifts inhibition, triggering the dim-light melatonin onset (DLMO) that marks biological night (Arendt, 2005, *J Biol Rhythms*; plasma $t_{1/2} \approx 30\text{–}60\text{ min}$). Melatonin feeds back onto SCN **MT1** (inhibiting SCN wake firing) and **MT2** (phase-shifting) receptors, lowering core body temperature and opening the sleep gate.

2. **Process S — Homeostatic Sleep Pressure (`adenosine`):**
   - **Accumulation & Clearance:** During wakefulness, continuous synaptic activity and ATP hydrolysis increase extracellular **adenosine** in the basal forebrain and cortex, rising exponentially toward an asymptote (functional $\tau_{\text{rise}} \approx 16\text{–}18\text{ h}$) and declining exponentially during sleep ($\tau_{\text{decay}} \approx 4\text{ h}$; Borbély, 1982; Porkka-Heiskanen et al., 1997, *Science*). While free synaptic adenosine is cleared in seconds by nucleoside transporters/adenosine deaminase, the *extracellular tonic pool* tracks cumulative wake duration and intense neural/metabolic exertion (`sleepDebt`).
   - **Dual Receptor Mechanism (Huang, Urade & Hayaishi, 2011):**
     - **A1 Receptors (Inhibitory, $G_i$):** Widely expressed on wake-promoting cholinergic basal forebrain neurons, cortical pyramidal cells, and LHA orexin neurons — directly dampening arousal and slowing reaction/executive speed as `sleepDebt` accumulates.
     - **A2A Receptors (Excitatory, $G_s$):** Enriched in the ventral striatum/NAc and meningeal/preoptic sleep circuits, exciting GABAergic/galaninergic **VLPO** sleep-promoting neurons to initiate NREM slow-wave sleep (SWS).
   - **Continuous C×S Interaction:** As emphasized in Borbély et al. (2016), Process S and Process C interact continuously rather than merely crossing fixed thresholds: high sleep pressure blunts SCN electrical amplitude, while local cortical use-dependent slow waves can intrude into waking prefrontal circuits during sleep debt (Krause et al., 2017).

### 3.2 Saper's Flip-Flop Switch & Orexin Wake Stabilization

**Saper, Scammell & Lu (2005, *Nature*)** established that behavioral state transitions are governed by a bistable **hypothalamic flip-flop switch**:

- **The Two Mutually Inhibitory Poles:**
  1. **Sleep Pole (`vlpo_sleep_switch`):** Ventrolateral preoptic nucleus (VLPO) and median preoptic nucleus (MnPO) neurons release **GABA and galanin** to inhibit all major ascending arousal nuclei.
  2. **Arousal Pole:** Monoaminergic brainstem/hypothalamic nuclei — **Locus Coeruleus (LC-NE)**, **Dorsal Raphe (DRN 5-HT)**, **Tuberomammillary Nucleus (TMN histamine)**, plus cholinergic **PPT/LDT** — mutually inhibit the VLPO via norepinephrine and serotonin.
- **Why Bistability Matters:** Mutual inhibition ensures sharp, decisive transitions between consolidated wakefulness and consolidated sleep, preventing dangerous half-asleep twilight states in predator-rich forest habitats.
- **Orexin as the Switch Stabilizer:** Lateral hypothalamic **orexin** neurons strongly excite the monoaminergic arousal nuclei (especially LC-NE; Carter et al., 2012, *PNAS*) while receiving no direct reciprocal excitation from VLPO — acting as a "finger on the wake side of the switch" (Saper et al., 2005; Sakurai, 2007). Loss of orexin causes narcoleptic state instability. Crucially, orexin integrates **SCN circadian drive (`+`)**, **ghrelin/low glucose (`+`)**, and **threat/limbic inputs (`+`)**, allowing a starving or threatened chimpanzee to override moderate dusk sleep pressure, whereas high **adenosine (`-`)** and **melatonin-mediated SCN withdrawal** release the switch to flip decisively into sleep.

### 3.3 Overnight Sleep Architecture, Glymphatic Restoration & Chimpanzee Dusk Nesting Drive

1. **Glymphatic & Metabolic Restoration (Xie et al., 2013):**
   - During NREM slow-wave sleep (SWS), tonic locus coeruleus norepinephrine (`lc_ne`) drops precipitously. **Xie et al. (2013, *Science*)** demonstrated that this drop in central noradrenergic tone drives a **~60% expansion of brain interstitial space**, accelerating convective cerebrospinal fluid–interstitial fluid (CSF–ISF) exchange (**glymphatic clearance**) that flushes out wake-accumulated neurotoxic metabolites (such as $\beta$-amyloid and extracellular lactate) and restores synaptic/metabolic homeostasis.
   - If overnight sleep is fragmented by nocturnal stress, predators, or uncomfortable substrate (elevating nocturnal `lc_ne` and `cortisol`), interstitial expansion and glymphatic clearance are impaired, leaving residual `adenosine` / `sleepDebt` at dawn.

2. **Dusk Nesting Drive & Great Ape Sleep Architecture:**
   - Every weaned wild chimpanzee builds a fresh arboreal sleeping nest (platform) at dusk (`phase == 'dusk'`, ~17:30–19:00 local solar time; Fruth & Hohmann, 1996; Stewart, Pruetz & Hansell, 2007).
   - **Functional Ecology of Arboreal Nests:** Nest construction integrates three converging pressures: (a) **anti-predator safety** (height and terminal-branch placement deterring nocturnal felids/hyenas; Stewart & Pruetz, 2013), (b) **thermoregulation and pathogen/vector avoidance**, and (c) **biomechanical sleep stability** (Stewart et al., 2007).
   - **Sleep Intensity Hypothesis:** **Samson & Shumaker (2015)** and **Samson & Nunn (2015, *Evolutionary Anthropology*)** showed that engineered great ape sleeping platforms substantially reduce nocturnal postural micro-arousals, enabling deeper NREM slow-wave sleep and richer REM bouts compared to branch-sleeping monkeys — directly supporting great ape memory consolidation and cognitive flexibility.
   - **ChimpBench Integration:** At dusk, the convergence of falling daylight $\to$ rising `melatonin`, rising `adenosine` (`sleepDebt`), declining `scn_clock` wake signal, and pre-sleep SCN-AVP anticipatory thirst (Gizowski et al., 2016) produces a sharp emergent **dusk nesting drive** (`action == 'nest'`). Successful arboreal nesting maximizes overnight `vlpo_sleep_switch` depth, driving complete `adenosine` clearance, `glymphatic_clearance`, and high-fidelity `consolidate_sleep()` memory replay in `ladybug_memory.py` (handing off to `@plasticity-lit`).

---

## 4. Cross-System Couplings & Control Stability (Constellation Graph Interface)

To integrate cleanly with Pillar 2 (`@social-stress-lit`) and Pillar 3 (`@plasticity-lit`) inside `@synthesizer`'s `bio_constellation_graph.json`, below are the explicit directed signed couplings crossing out of and into the Metabolic, Osmotic & Circadian subsystem.

### 4.1 Explicit Cross-Pillar Directed Signed Edges

*(Aligned with Pillar 2 canonical IDs from #9 [`adrenaline_ne`, `cortisol_acute`, `allostatic_load`, `avp_social`, `pfc_control_gate`, `amygdala_threat_gate`] and Pillar 3 canonical IDs from #10 [`dopamine_tonic`, `dopamine_phasic`, `norepinephrine_lc`, `cortisol_chronic`, `bdnf`].)*

| Source Node (Canonical ID) | Target Node (Canonical ID) | Sign | Timescale | Biological Mechanism & ChimpBench Impact | Key Reference(s) |
| :--- | :--- | :---: | :---: | :--- | :--- |
| `cortisol_acute` *(Pillar 2)* | `blood_glucose` | `+` | Hours | Stimulates hepatic gluconeogenesis and amino-acid/lipid substrate mobilization to fuel acute stress/fight-or-flight. | Sapolsky, Romero & Munck (2000) |
| `allostatic_load` / `cortisol_acute` *(Pillar 2)* | `insulin` *(sensitivity)* | `-` | Hours–Days | Postreceptor defect causing peripheral insulin resistance and impaired suppression of hepatic glucose output; chronic `allostatic_load` (`cortisol_chronic`) drives sustained metabolic dysfunction. | Rizza, Mandarino & Gerich (1982); Sapolsky et al. (2000) |
| `adrenaline_ne` *(Pillar 2)* | `glucagon` | `+` | Seconds–Mins | Sympathetic $\beta_2$-adrenergic stimulation triggers rapid hepatic glycogenolysis and glucagon release during acute threats (`stimuli`: viper/predator). | Sapolsky et al. (2000); Unger & Cherrington (2012) |
| `adrenaline_ne` *(Pillar 2)* | `insulin` | `-` | Seconds–Mins | $\alpha_2$-adrenergic inhibition of pancreatic $\beta$-cells halts anabolic storage during acute threat mobilization. | Sapolsky et al. (2000) |
| `adrenaline_ne` / `norepinephrine_lc` *(Pillar 2/3)* | `vlpo_sleep_switch` | `-` | Seconds–Mins | Noradrenergic inhibition of VLPO immediately breaks sleep/drowsiness during nocturnal predator or stranger intrusions (`strangersHeard`). | Saper, Scammell & Lu (2005) |
| `ghrelin` | `dopamine_tonic` *(VTA/NAc, Pillar 3)* | `+` | Minutes–Hours | Direct GHSR binding on VTA dopamine neurons elevates firing, excitatory synapse density, and NAc incentive salience ("wanting"), converting caloric need into motivated foraging exploration. | Abizaid et al. (2006) |
| `leptin` | `dopamine_tonic` *(VTA/NAc, Pillar 3)* | `-` | Hours–Days | LepRb signaling in VTA dampens mesolimbic dopaminergic firing and incentive salience of food cues when fat reserves (`relReserve`) are replete. | Morton et al. (2006) |
| `insulin` | `dopamine_tonic` *(VTA/NAc, Pillar 3)* | `-` | Minutes–Hours | Central insulin signaling increases dopamine reuptake / reduces VTA firing postprandially, attenuating food-seeking salience after a ripe-fruit meal. | Schwartz et al. (2000); Morton et al. (2006) |
| `orexin` | `adrenaline_ne` / `norepinephrine_lc` *(Pillar 2/3)* | `+` | Seconds–Mins | Dense LHA orexin projections strongly excite LC noradrenergic neurons, driving rapid sleep-to-wake transitions and foraging vigilance. | Sakurai (2007); Carter et al. (2012) |
| `orexin` | `dopamine_tonic` / `dopamine_phasic` *(VTA, Pillar 3)* | `+` | Seconds–Mins | Orexin-A activates OX1R on VTA dopamine neurons to potentiate NMDAR synaptic plasticity, gating goal-directed reward learning during hungry exploration. | Borgland et al. (2006); Sakurai (2007) |
| `adenosine` (`sleep_debt`) | `cortisol_acute` / `allostatic_load` *(Pillar 2)* | `+` | Hours–Days | Cumulative sleep restriction elevates evening nadir cortisol and sympathetic tone, adding to allostatic load (Type 1 metabolic/homeostatic stress). | Spiegel, Leproult & Van Cauter (1999) |
| `adenosine` (`sleep_debt`) | `insulin` *(sensitivity)* | `-` | Hours–Days | Multi-night sleep debt reduces glucose tolerance and insulin sensitivity by ~30–40%, lowers leptin, and raises ghrelin. | Spiegel et al. (1999) |
| `adenosine` (`sleep_debt`) | `pfc_control_gate` *(Pillar 2/3)* | `-` | Hours | Prefrontal metabolic fatigue and local slow-wave intrusions degrade working memory, planning, and top-down impulse control (also permitting fear renewal by weakening PFC extinction gating). | Krause et al. (2017) |
| `adenosine` (`sleep_debt`) | `amygdala_threat_gate` *(Pillar 2)* | `+` | Hours | Loss of mPFC–amygdala top-down inhibitory connectivity amplifies amygdala reactivity (~60% elevation), biasing sleep-deprived chimps toward impulsive threat/conflict reactions. | Krause et al. (2017) |
| `energyDeficit` (`low_glucose` / `low_leptin`) | `cortisol_acute` *(Pillar 2)* | `+` | Hours–Days | Sustained energetic shortfall triggers Type 1 allostatic HPA mobilization to sustain gluconeogenesis during fruit-scarcity bottlenecks. | Sapolsky et al. (2000); Wessling et al. (2018b) |
| `scn_clock` | `sfo_ovlt` *(via SCN AVP)* | `+` | Hours (Dusk) | Clock-driven SCN vasopressin excites OVLT V1a receptors in late afternoon/dusk, triggering anticipatory pre-sleep drinking. | Gizowski, Zaelzer & Bourque (2016) |
| `scn_clock` | `cortisol_acute` *(Dawn CAR)* | `+` | Hours (Dawn) | SCN-PVN circadian gating drives the dawn cortisol awakening surge, mobilizing morning glucose and waking alertness (`phase == 'dawn'`). | Reppert & Weaver (2002); Sapolsky et al. (2000) |
| `avp_osmotic` *(parvocellular PVN co-activation)* | `cortisol_acute` *(HPA ACTH)* | `+` | Minutes | Severe osmotic stress / dehydration co-activates parvocellular PVN AVP, which synergizes with CRH to amplify pituitary ACTH and cortisol secretion. | Bourque (2008); Sapolsky et al. (2000) |
| `vlpo_sleep_switch` | `glymphatic_clearance` | `+` | Hours (Night) | Deep NREM sleep (with suppressed `adrenaline_ne`) expands brain interstitial space by ~60%, clearing extracellular metabolites and resetting `adenosine` / `sleepDebt`. | Xie et al. (2013) |
| `vlpo_sleep_switch` | `systems_consolidation` *(Pillar 3)* | `+` | Hours (Night) | Arboreal-nest-stabilized NREM SWS + REM (with low `acetylcholine` / `norepinephrine_lc`) gates SWR replay, schema assimilation, and SHY downscaling (`ladybug_memory.py: consolidate_sleep()`). | Samson & Nunn (2015); Borbély et al. (2016) |

### 4.2 Control-Theoretic Stability Analysis (Preventing Runaway Feedback Loops)

When coupled into a live differential-equation constellation (`bio_constellation_graph.json`), cross-system loops (such as `adenosine/sleep_debt` $\xrightarrow{+}$ `cortisol` $\xrightarrow{-}$ `vlpo_sleep_switch` $\xrightarrow{-}$ `glymphatic_clearance` $\to$ more `sleep_debt`, or `ghrelin` $\xrightarrow{+}$ `vta_dopamine` $\to$ foraging) could risk positive-feedback instability unless anchored by biological negative feedback and saturation bounds. Six structural damping loops guarantee stability on `[0, 1]`:

1. **Glycemic Push-Pull Loop:** `blood_glucose` $\xrightarrow{+}$ `insulin` $\xrightarrow{-}$ `blood_glucose` paired with `blood_glucose` $\xrightarrow{-}$ `glucagon` $\xrightarrow{+}$ `blood_glucose` forms an unconditionally stable homeostatic clamp around baseline `~0.50`.
2. **Dual-Timescale Feeding Brake (Gut-Ceiling Clamp):** `action:eat` $\xrightarrow{+}$ `gutFill` $\xrightarrow{+}$ `cck`/`glp1` $\xrightarrow{-}$ `agrp_npy` (fast brake, mins) AND `relReserve` $\xrightarrow{+}$ `leptin` $\xrightarrow{-}$ `agrp_npy`/`orexin`/`vta_dopamine` (slow brake, days). Prevents unbounded eating even during ripe-fruit windfalls.
3. **Anticipatory Thirst Brake:** `action:drink` $\xrightarrow{+}$ `mnpo_glp1r` $\xrightarrow{-}$ `sfo_ovlt` (seconds) precedes true osmotic absorption (`plasma_osmolality` $\downarrow$ over 15–30 min), eliminating polydipsia oscillation (Augustine et al., 2018; Zimmerman et al., 2016).
4. **Hysteretic Sleep-Wake Flip-Flop with Homeostatic Reset:** High `adenosine` eventually overrides moderate `cortisol` and `orexin` via A1/A2A receptors (especially once `scn_clock` wake drive drops and `melatonin` rises at night), while overnight `vlpo_sleep_switch` exponentially decays `adenosine` back toward `0.05` (Borbély, 1982; Saper et al., 2005). To prevent pathological insomnia lock-in under chronic stress, the `cortisol -> vlpo_sleep_switch` inhibitory weight MUST be bounded strictly below maximum combined `adenosine + melatonin` sleep drive!
5. **Sensory AgRP Reset:** Sighting ripe food immediately dampens `agrp_npy` search urgency (Chen et al., 2015), preventing frantic patch-abandonment once at a crown.
6. **Bounded Hill/Sigmoid Activation:** All hormone targets saturate smoothly on `[0, 1]` via logistic or Hill kinetics ($x^h / (K^h + x^h)$), matching receptor occupancy ceilings in real endocrinology.

### 4.3 Lifespan & Reproductive State Modifiers (Interface to `@plasticity-lit`)

Per ChimpBench's `Chimp` life-history fields (`stage`, `lactating`, `pregnancy`, `age`), Pillar 1 parameters shift predictably across primate life history:
- **`juvenile`:** Higher mass-specific metabolic turnover, smaller absolute `gutFill` reserve buffer (faster `ghrelin` onset), higher nocturnal sleep requirement (`adenosine` accumulation rate $\times 1.15$).
- **`lactating_mother` (`lactating == true`):** Substantial lactational energetic and water draw (+25–40% energy expenditure and fluid turnover; Emery Thompson et al., 2009; Pontzer et al., 2021), accelerating `relReserve` depletion, lowering baseline `leptin`, and elevating `sfo_ovlt` / `avp` hydration sensitivity while constraining long-distance travel.
- **`elder`:** Attenuated nocturnal pineal `melatonin` amplitude and flatter `scn_clock` circadian contrast (more fragmented sleep; Arendt, 2005), modestly reduced peripheral `insulin` sensitivity, and higher baseline metabolic vulnerability during dry-season fallback bottlenecks.

---

## 5. Timescales & Digital Analog Reference Table

> **Modeling Note on Half-Lives vs. Functional Timescales:** Molecular plasma half-lives ($t_{1/2,\text{mol}}$) are often far shorter than the *effective behavioral/homeostatic signaling timescale* ($\tau_{\text{eff}}$) governing ChimpBench's decision loop (steps of minutes to hours). For example, endogenous leptin clears from plasma in ~25–90 min, yet adipose secretion shifts slowly across days; extracellular adenosine turns over in seconds at synapses, yet the tonic basal forebrain pool integrates wakefulness over ~16–18 hours. Both values are reported below so `@synthesizer` parameterizes `decay_half_life_h` accurately without timescale mismatch.

| Canonical ID | Signal / Node | Category | Normalized Baseline (0–1) | Molecular $t_{1/2}$ / Functional $\tau_{\text{eff}}$ | Primary Triggers (Percepts / Actions) | Downstream Targets (`+` excit, `-` inhib, `~` mod) | ChimpBench Mapping (`bio-meta.ts` / `BodyPercept`) | Key Verified Citations |
| :--- | :--- | :--- | :---: | :--- | :--- | :--- | :--- | :--- |
| `blood_glucose` | Blood Glucose | `sensor` / metabolite | `0.45–0.55` | Flux: `15–60 min` (meal absorption & hepatic buffer) | `+` ripe-fruit ingestion, `glucagon`, `cortisol`; `-` travel/foraging cost, `insulin` uptake | `+` `insulin`, `pomc_cart`; `-` `glucagon`, `agrp_npy`, `orexin` | Driven by `energyDeficit`, `dEnergy`, `relReserve`, ripe-fruit `cropKcal` | Schwartz et al. (2000); Unger & Cherrington (2012) |
| `insulin` | Insulin (Pancreatic $\beta$-cell) | `hormone` | `0.20–0.35` *(peaks `0.85` post-fruit)* | Plasma $t_{1/2}$: `3–5 min` / Functional $\tau$: `30–90 min` | `+` `blood_glucose`, `glp1`; `-` `lc_ne`/`adrenaline`, fasting; `~` sensitivity cut by `cortisol`, `sleep_debt` | `-` `blood_glucose`, `agrp_npy`, `vta_dopamine`, `glucagon`; `+` `pomc_cart`, glycogen storage | Tracks positive `dEnergy` & ripe-fruit pulses (wild biomarker: C-peptide) | Schwartz et al. (2000); Emery Thompson et al. (2009); Rizza et al. (1982) |
| `glucagon` | Glucagon (Pancreatic $\alpha$-cell) | `hormone` | `0.25–0.40` | Plasma $t_{1/2}$: `3–6 min` / Functional $\tau$: `30–60 min` | `+` low `blood_glucose`, `lc_ne`/`adrenaline`, fasting; `-` `insulin`, `glp1`, high `blood_glucose` | `+` `blood_glucose` (hepatic glycogenolysis & gluconeogenesis) | Activated when `energyDeficit` rises or `stress`/`acute` spikes | Unger & Cherrington (2012); Sapolsky et al. (2000) |
| `ghrelin` | Acyl-Ghrelin (Gastric X/A cells) | `hormone` | `0.25–0.40` *(preprandial `0.80`)* | Plasma $t_{1/2}$: `10–30 min` / Functional $\tau$: `1–3 h` | `+` empty stomach (`gutFill` $\to 0$), falling `blood_glucose`, `sleep_debt`; `-` caloric ingestion, `insulin`, `leptin` | `+` `agrp_npy`, `orexin`, `vta_dopamine` (foraging drive); `-` `pomc_cart` | Inversely tracks `gutFill` & `relReserve`; drives `hunger` & search urgency | Kojima et al. (1999); Cummings et al. (2001); Abizaid et al. (2006) |
| `leptin` | Leptin (Adipose tissue) | `hormone` | `0.45–0.65` *(tracks body fat)* | Plasma $t_{1/2}$: `25–90 min` / Functional $\tau$: `24–72 h` (days) | `+` sustained positive `relReserve` (fat stores); `-` multi-day caloric deficit, `lactating`, `sleep_debt` | `+` `pomc_cart`; `-` `agrp_npy`, `orexin`, `vta_dopamine`; `~` gates reproductive/immune investment | Maps directly to slow moving average of `relReserve` (`-1.2..1.0` $\to$ `0..1`) | Zhang et al. (1994); Morton et al. (2006); Spiegel et al. (1999) |
| `cck` | Cholecystokinin (Duodenal I-cells) | `hormone` | `0.10–0.20` *(meal peak `0.85`)* | Plasma $t_{1/2}$: `1–4 min` / Functional $\tau$: `15–45 min` | `+` gastric distension (`gutFill` rise), dietary lipid/protein intake | `+` vagal-NTS satiety brake, `pomc_cart`; `-` `agrp_npy`, meal continuation | Driven by rapid positive $\Delta$`gutFill` during `action == 'eat'` | Gibbs, Young & Smith (1973a, 1973b); Morton et al. (2006) |
| `glp1` | Glucagon-Like Peptide-1 (L-cells / NTS) | `hormone` / `neuromodulator` | `0.15–0.25` *(post-meal `0.80`)* | Plasma $t_{1/2}$: `2–3 min` / Functional $\tau$: `30–90 min` (central NTS) | `+` nutrient arrival in ileum/colon (`gutFill`, `hindFill`, carbohydrates) | `+` `insulin` (incretin), `pomc_cart`, gastric emptying brake; `-` `glucagon`, `agrp_npy`, `vta_dopamine` | Driven by `gutFill` + `hindFill` postprandial load (enforces gut-ceiling satiety) | Drucker (2018); Morton et al. (2006) |
| `agrp_npy` | Arcuate NPY/AgRP Neurons | `circuit` | `0.25–0.40` | Neural: `seconds–mins` / Drive integration: `hours` | `+` `ghrelin`, low `blood_glucose`, low `leptin`; `-` `leptin`, `insulin`, `cck`, `glp1`, **sight/smell of ripe food** | `+` **Hunger / Foraging Drive**, `orexin`; `-` `pomc_cart` (local GABA) | Core hunger search engine; rapidly dips on sighting high `cropKcal` tree | Schwartz et al. (2000); Chen et al. (2015); Sternson & Eiselt (2017) |
| `pomc_cart` | Arcuate POMC/CART Neurons | `circuit` | `0.45–0.60` | Neural: `mins–hours` | `+` `leptin`, `insulin`, `blood_glucose`, `cck`, `glp1`; `-` `agrp_npy` GABA | `-` **Hunger Drive** (via PVN MC4R); `+` autonomic energy expenditure / rest-and-digest | Tracks post-meal satiety & high `relReserve` sufficiency | Schwartz et al. (2000); Morton et al. (2006); Sternson & Eiselt (2017) |
| `orexin` | Orexin / Hypocretin (LHA) | `neuromodulator` | `0.55–0.75` *(day)* / `0.05–0.15` *(night)* | Neural: `seconds–mins` / Tonic CSF: `hours` (circadian) | `+` `scn_clock` (day), `ghrelin`, low `blood_glucose`, acute threat/limbic arousal; `-` `adenosine` (A1), `leptin`, high `blood_glucose` | `+` `lc_ne` (arousal), `vta_dopamine` (foraging reward), wake-side of flip-flop switch; `-` `vlpo_sleep_switch` (indirect via monoamines) | Bridges `hunger` + `phase == 'day'` + `vigilanceDebt` into active foraging/arousal | Yamanaka et al. (2003); Saper et al. (2005); Borgland et al. (2006); Sakurai (2007); Carter et al. (2012) |
| `plasma_osmolality` | Plasma Osmolality | `sensor` | `0.20–0.30` *(normo-osmotic `~290 mOsm/kg`)* | Systemic equilibration: `15–60 min` | `+` evaporative loss (`thermalDebt`/`heat`), dry fallback food, travel exertion, `lactating`; `-` water drinking, ripe-fruit moisture absorption | `+` `sfo_ovlt` osmoreceptors, `avp` | Direct analog of `waterDeficit` (`0..2` normalized to `0..1`) + `thermalDebt` flux | Bourque (2008); Pontzer et al. (2021); Wessling et al. (2018a, 2018b) |
| `sfo_ovlt` | SFO / OVLT Lamina Terminalis Thirst Circuit | `circuit` | `0.15–0.30` | Fast anticipatory: `seconds–mins` / Systemic: `hours` | `+` `plasma_osmolality`, `angiotensin_ii`, `scn_clock` (dusk AVP), dry-food prandial cue; `-` MnPO-GLP1R oropharyngeal liquid gulping, gut hypotonicity | `+` **Thirst Drive** (negative reinforcement), `avp` release | Drives `action == 'drink'` urgency; fast-quenched on drinking before absorption completes | Bourque (2008); Zimmerman et al. (2016, 2019); Augustine et al. (2018); Gizowski et al. (2016) |
| `avp_osmotic` | Arginine Vasopressin (Systemic AVP / ADH; distinct from Pillar-2 `avp_social`) | `hormone` | `0.20–0.30` | Plasma $t_{1/2}$: `10–20 min` / Renal effect: `30–90 min` | `+` `sfo_ovlt` hyperosmolality, `angiotensin_ii`, hypovolemia; `-` rapid drinking (oropharyngeal reflex) | `-` renal water loss rate (`waterDeficit` drift); `+` `cortisol_acute` HPA ACTH synergy (parvocellular co-activation) | Conserves water when `waterDeficit` rises; spikes under heat/dry-season stress | Bourque (2008); Gizowski et al. (2016) |
| `angiotensin_ii` | Angiotensin II (RAAS) | `hormone` | `0.15–0.25` | Plasma $t_{1/2}$: `15–30 s` / Tissue $\tau$: `15–30 min` | `+` hypovolemia (severe `waterDeficit`, `injury` blood loss, severe `thermalDebt`), sympathetic renin drive | `+` `sfo_ovlt` thirst & salt appetite, `aldosterone`, `avp`, vasoconstriction | Activates under severe dehydration, heat load, or injury | Fitzsimons (1998) |
| `aldosterone` | Aldosterone (Adrenal zona glomerulosa) | `hormone` | `0.20–0.30` | Plasma $t_{1/2}$: `15–20 min` / Genomic $\tau$: `1–4 h` | `+` `angiotensin_ii`, hyperkalemia, ACTH | `-` renal $\text{Na}^+$/water excretion (slow volume restoration) | Slow multi-hour fluid/electrolyte conservation buffer | Fitzsimons (1998) |
| `scn_clock` | Suprachiasmatic Nucleus (Process C Wake Drive) | `circuit` | Sinusoid `0.10` *(03:00)* $\to$ `0.90` *(15:00–17:00)* | Period: `24 h` (entrained daily by dawn/dusk light) | `+` retinal melanopsin ipRGC daylight (`phase == 'dawn'|'day'`); `-` nocturnal `melatonin` (MT1 feedback) | `+` `orexin` (daytime wake), `cortisol` (dawn CAR), `avp` (dusk anticipatory thirst); `-` pineal `melatonin` (during daylight) | Direct function of `hour` (`0..24`) & `phase` (`dawn|day|dusk|night`) | Berson et al. (2002); Reppert & Weaver (2002); Borbély et al. (2016) |
| `melatonin` | Melatonin (Pineal gland) | `hormone` | `0.05` *(day)* / `0.85–0.95` *(night)* | Plasma $t_{1/2}$: `30–60 min` / Light suppression: `5–15 min` | `+` darkness (`phase == 'dusk'|'night'`) gated by `scn_clock`; `-` daylight irradiance (ipRGC-SCN pathway) | `-` `scn_clock` wake firing (MT1), core temp; `+` **Sleep / Dusk Nesting Gate** (permissive to `vlpo_sleep_switch`) | Sharp rise during `phase == 'dusk'` (`hour >= 17.5`), flat low in `day`, drops at `dawn` | Lewy et al. (1980); Arendt (2005); Berson et al. (2002) |
| `adenosine` | Extracellular Adenosine (Process S Homeostat) | `neuromodulator` | `0.08` *(dawn post-sleep)* $\to$ `0.85` *(dusk/deprived)* | Synaptic $t_{1/2}$: `< 10 s` / Homeostatic tonic $\tau_{\text{rise}}$: `16–18 h`, $\tau_{\text{decay}}$: `~4 h` | `+` cumulative wakefulness, intense foraging/cognitive/vigilance load; `-` NREM SWS (`vlpo_sleep_switch` & `glymphatic_clearance`) | `-` `orexin` & basal forebrain arousal (A1), `dlpfc_control`, `insulin` sensitivity; `+` `vlpo_sleep_switch` (A2A), `cortisol` (when chronic), `amygdala_reactivity` | Direct neurochemical analog of `sleepDebt` / `sleepPressure` (`slp`) | Borbély (1982, 2016); Porkka-Heiskanen et al. (1997); Huang et al. (2011); Spiegel et al. (1999); Krause et al. (2017) |
| `vlpo_sleep_switch` | VLPO Sleep-Promoting Flip-Flop Switch | `circuit` | `0.05` *(day wake)* / `0.90` *(deep night sleep)* | State flip: `minutes` / Consolidation: `hours` | `+` `adenosine` (A2A), `melatonin` gate, secure arboreal nest (`action == 'nest'`); `-` `lc_ne`, `orexin`, `scn_clock` wake drive, acute `stimuli` | `-` `lc_ne`, `orexin`, ascending arousal; `+` `glymphatic_clearance`, `systems_consolidation`, `adenosine` clearance | Drives nocturnal sleep state & gates `ladybug_memory.py: consolidate_sleep()` | Saper, Scammell & Lu (2005); Xie et al. (2013); Samson & Nunn (2015); Stewart et al. (2007) |

### 5.1 Recommended Bounded Update Prototypes (for `@synthesizer`)

To help `@synthesizer` encode these timescales cleanly into `04-neurosymbolic-bio-graph-spec.md` and `bio_constellation_graph.json`, every continuous node $x_i \in [0, 1]$ can follow a bounded leaky-integrator update over step duration $\Delta t$ (in hours, `bioDelta.dtH`):

$$x_i(t + \Delta t) = \text{clip}_{[0,1]}\!\left( x_i(t) + \left(1 - e^{-\Delta t / \tau_i}\right) \left[ \sigma\!\left( b_i + \sum_{j} w_{ji}\, \phi_{ji}(x_j) \right) - x_i(t) \right] \right)$$

where $\tau_i = t_{1/2,\text{eff},i} / \ln 2$ uses the **functional signaling timescale** from the table above (preventing numerical stiffness on multi-minute ChimpBench steps while preserving exact timescale separation across seconds/minutes/hours/days), and special event pulses handle fast feedforward resets:
- **Anticipatory Thirst Quench Pulse:** On `action == 'drink'`, inject immediate negative transient $-\Delta_{\text{quench}}$ into `sfo_ovlt` (decaying over $\tau \approx 0.25\text{ h}$) while `plasma_osmolality` equilibrates over $\tau \approx 0.5\text{ h}$.
- **Fruit-Water Coupling:** On ripe-fruit ingestion (`cropKcal > 0`, low fiber), update both `blood_glucose` (`+`) and preformed water absorption (`plasma_osmolality` `-`, weighted ~0.6–0.75 of fruit wet mass), whereas fallback THV/leaves increment `gutFill` strongly with low `blood_glucose` yield and negligible water relief.
- **Sensory AgRP Dip:** Sighting a rich fruit tree (`cropKcal` high, nearby) transiently dampens `agrp_npy` search tension (Chen et al., 2015) while `orexin` + `vta_dopamine` maintain approach vigor.
- **Bistable Sleep Switch (`vlpo_sleep_switch`):** Steep sigmoid gain ($k \ge 8$) over $(\text{adenosine} + \text{melatonin} + \text{nest\_bonus}) - (\text{scn\_wake} + \text{orexin} + \text{lc\_ne})$, with bounded `cortisol` inhibition so severe `adenosine` still enforces recovery sleep.

---

## 6. Verified Academic References

- Abizaid, A., Liu, Z.-W., Andrews, Z. B., Shanabrough, M., Borok, E., Elsworth, J. D., Roth, R. H., Sleeman, M. W., Picciotto, M. R., Tschöp, M. H., Gao, X.-B., & Horvath, T. L. (2006). Ghrelin modulates the activity and synaptic input organization of midbrain dopamine neurons while promoting appetite. *Journal of Clinical Investigation*, 116(12), 3229–3239.
- Arendt, J. (2005). Melatonin: Characteristics, concerns, and prospects. *Journal of Biological Rhythms*, 20(4), 291–303.
- Augustine, V., Gokce, S. K., Lee, S., Wang, B., Davidson, T. J., Reimann, F., Gribble, F., Deisseroth, K., Lois, C., & Oka, Y. (2018). Hierarchical neural architecture underlying thirst regulation. *Nature*, 555(7695), 204–209.
- Berson, D. M., Dunn, F. A., & Takao, M. (2002). Phototransduction by retinal ganglion cells that set the circadian clock. *Science*, 295(5557), 1070–1073.
- Borbély, A. A. (1982). A two process model of sleep regulation. *Human Neurobiology*, 1(3), 195–204.
- Borbély, A. A., Daan, S., Wirz-Justice, A., & Deboer, T. (2016). The two-process model of sleep regulation: A reappraisal. *Journal of Sleep Research*, 25(2), 131–143.
- Borgland, S. L., Taha, S. A., Sarti, F., Fields, H. L., & Bonci, A. (2006). Orexin A in the VTA is critical for the induction of synaptic plasticity and behavioral sensitization to cocaine. *Neuron*, 49(4), 589–601.
- Bourque, C. W. (2008). Central mechanisms of osmosensation and systemic osmoregulation. *Nature Reviews Neuroscience*, 9(7), 519–531.
- Carter, M. E., Brill, J., Bonnavion, P., Huguenard, J. R., Huerta, R., & de Lecea, L. (2012). Mechanism for Hypocretin-mediated sleep-to-wake transitions. *Proceedings of the National Academy of Sciences (PNAS)*, 109(39), E2635–E2644.
- Chen, Y., Lin, Y.-C., Kuo, T.-W., & Knight, Z. A. (2015). Sensory detection of food rapidly modulates arcuate feeding circuits. *Cell*, 160(5), 829–841.
- Conklin-Brittain, N. L., Wrangham, R. W., & Hunt, K. D. (1998). Dietary response of chimpanzees and cercopithecines to seasonal variation in fruit abundance. I. Antifeedants. *International Journal of Primatology*, 19(6), 949–970.
- Cummings, D. E., Purnell, J. Q., Frayo, R. S., Schmidova, K., Wisse, B. E., & Weigle, D. S. (2001). A preprandial rise in plasma ghrelin levels suggests a role in meal initiation in humans. *Diabetes*, 50(8), 1714–1719.
- Drucker, D. J. (2018). Mechanisms of action and therapeutic application of glucagon-like peptide-1. *Cell Metabolism*, 27(4), 740–756.
- Emery Thompson, M., Muller, M. N., Wrangham, R. W., Lwanga, J. S., & Potts, K. B. (2009). Urinary C-peptide tracks seasonal and individual variation in energy balance in wild chimpanzees. *Hormones and Behavior*, 55(2), 299–305.
- Fitzsimons, J. T. (1998). Angiotensin, thirst, and sodium appetite. *Physiological Reviews*, 78(3), 583–686.
- Fruth, B., & Hohmann, G. (1996). Nest building behavior in the great apes: The great leap forward? In W. C. McGrew, L. F. Marchant, & T. Nishida (Eds.), *Great Ape Societies* (pp. 225–240). Cambridge University Press.
- Gibbs, J., Young, R. C., & Smith, G. P. (1973a). Cholecystokinin decreases food intake in rats. *Journal of Comparative and Physiological Psychology*, 84(4), 488–495.
- Gibbs, J., Young, R. C., & Smith, G. P. (1973b). Cholecystokinin elicits satiety in rats with open gastric fistulas. *Nature*, 245(5424), 323–325.
- Gizowski, C., Zaelzer, C., & Bourque, C. W. (2016). Clock-driven vasopressin neurotransmission mediates anticipatory thirst prior to sleep. *Nature*, 537(7622), 685–688.
- Huang, Z.-L., Urade, Y., & Hayaishi, O. (2011). The role of adenosine in the regulation of sleep. *Current Topics in Medicinal Chemistry*, 11(8), 1047–1057.
- Keramati, M., & Gutkin, B. (2014). Homeostatic reinforcement learning for integrating reward collection and physiological stability. *eLife*, 3, e04811.
- Kojima, M., Hosoda, H., Date, Y., Nakazato, M., Matsuo, H., & Kangawa, K. (1999). Ghrelin is a growth-hormone-releasing acylated peptide from stomach. *Nature*, 402(6762), 656–660.
- Krause, A. J., Simon, E. B., Mander, B. A., Greer, S. M., Saletin, J. M., Goldstein-Piekarski, A. N., & Walker, M. P. (2017). The sleep-deprived human brain. *Nature Reviews Neuroscience*, 18(7), 404–418.
- Lambert, J. E. (1998). Primate digestion: Interactions among anatomy, physiology, and feeding ecology. *Evolutionary Anthropology*, 7(1), 8–20.
- Leib, D. E., Zimmerman, C. A., Poormoghaddam, A., Huey, E. L., Ahn, J. S., Lin, Y.-C., Tan, C. L., Chen, Y., & Knight, Z. A. (2017). The forebrain thirst circuit drives drinking through negative reinforcement. *Neuron*, 96(6), 1272–1281.
- Lewy, A. J., Wehr, T. A., Goodwin, F. K., Newsome, D. A., & Markey, S. P. (1980). Light suppresses melatonin secretion in humans. *Science*, 210(4475), 1267–1269.
- Marshall, A. J., & Wrangham, R. W. (2007). Evolutionary consequences of fallback foods. *International Journal of Primatology*, 28(6), 1219–1235.
- Milton, K., & Demment, M. W. (1988). Digestion and passage kinetics of chimpanzees fed high and low fiber diets and comparison with human data. *The Journal of Nutrition*, 118(9), 1082–1088.
- Morton, G. J., Cummings, D. E., Baskin, D. G., Barsh, G. S., & Schwartz, M. W. (2006). Central nervous system control of food intake and body weight. *Nature*, 443(7109), 289–295.
- Pontzer, H., Raichlen, D. A., Wood, B. M., Emery Thompson, M., Racette, S. B., et al. (2021). Evolution of water conservation in humans. *Current Biology*, 31(9), 1805–1810.e5.
- Porkka-Heiskanen, T., Strecker, R. E., Thakkar, M., Bjorkum, A. A., Greene, R. W., & McCarley, R. W. (1997). Adenosine: A mediator of the sleep-inducing effects of prolonged wakefulness. *Science*, 276(5316), 1265–1268.
- Reppert, S. M., & Weaver, D. R. (2002). Coordination of circadian timing in mammals. *Nature*, 418(6901), 935–941.
- Rizza, R. A., Mandarino, L. J., & Gerich, J. E. (1982). Cortisol-induced insulin resistance in man: Impaired suppression of glucose production and stimulation of glucose utilization due to a postreceptor defect of insulin action. *The Journal of Clinical Endocrinology & Metabolism*, 54(1), 131–138.
- Sakurai, T. (2007). The neural circuit of orexin (hypocretin): Maintaining sleep and wakefulness. *Nature Reviews Neuroscience*, 8(3), 171–181.
- Samson, D. R., & Nunn, C. L. (2015). Sleep intensity and the evolution of human cognition. *Evolutionary Anthropology*, 24(6), 225–237.
- Samson, D. R., & Shumaker, R. W. (2015). Orangutan sleep architecture and the evolutionary role of a matrifocal design in great ape sleeping platform complexity. *American Journal of Physical Anthropology*, 157(4), 681–688.
- Saper, C. B., Scammell, T. E., & Lu, J. (2005). Hypothalamic regulation of sleep and circadian rhythms. *Nature*, 437(7063), 1257–1263.
- Sapolsky, R. M., Romero, L. M., & Munck, A. U. (2000). How do glucocorticoids influence stress responses? Integrating permissive, suppressive, stimulatory, and preparative actions. *Endocrine Reviews*, 21(1), 55–89.
- Schwartz, M. W., Woods, S. C., Porte, D., Seeley, R. J., & Baskin, D. G. (2000). Central nervous system control of food intake. *Nature*, 404(6778), 661–671.
- Spiegel, K., Leproult, R., & Van Cauter, E. (1999). Impact of sleep debt on metabolic and endocrine function. *The Lancet*, 354(9188), 1435–1439.
- Sternson, S. M., & Eiselt, A.-K. (2017). Three pillars for the neural control of appetite. *Annual Review of Physiology*, 79, 401–423.
- Stewart, F. A., & Pruetz, J. D. (2013). Do chimpanzee nests serve an anti-predatory function? *American Journal of Primatology*, 75(6), 593–604.
- Stewart, F. A., Pruetz, J. D., & Hansell, M. H. (2007). Do chimpanzees build comfortable nests? *American Journal of Primatology*, 69(12), 930–939.
- Unger, R. H., & Cherrington, A. D. (2012). Glucagonocentric restructuring of diabetes: A pathophysiologic and therapeutic makeover. *Journal of Clinical Investigation*, 122(1), 4–12.
- Wessling, E. G., Deschner, T., Mundry, R., Pruetz, J. D., Wittig, R. M., & Kühl, H. S. (2018a). Seasonal variation in physiology challenges the notion of chimpanzees (*Pan troglodytes verus*) as a forest-adapted species. *Frontiers in Ecology and Evolution*, 6, 60.
- Wessling, E. G., Kühl, H. S., Mundry, R., Deschner, T., & Pruetz, J. D. (2018b). The costs of living at the edge: Seasonal stress in wild savanna-dwelling chimpanzees. *Journal of Human Evolution*, 121, 1–11.
- Wrangham, R. W. (1977). Feeding behaviour of chimpanzees in Gombe National Park, Tanzania. In T. H. Clutton-Brock (Ed.), *Primate Ecology: Studies of Feeding and Ranging Behaviour in Lemurs, Monkeys and Apes* (pp. 503–538). Academic Press.
- Wrangham, R. W. (2009). *Catching Fire: How Cooking Made Us Human*. Basic Books.
- Wrangham, R. W., Conklin, N. L., Chapman, C. A., & Hunt, K. D. (1991). The significance of fibrous foods for Kibale Forest chimpanzees. *Philosophical Transactions of the Royal Society of London. Series B: Biological Sciences*, 334(1270), 171–179.
- Xie, L., Kang, H., Xu, Q., Chen, M. J., Liao, Y., Thiyagarajan, M., O'Donnell, J., Christensen, D. J., Nicholson, C., Iliff, J. J., Takano, T., Deane, R., & Nedergaard, M. (2013). Sleep drives metabolite clearance from the adult brain. *Science*, 342(6156), 373–377.
- Yamanaka, A., Beuckmann, C. T., Willie, J. T., Hara, J., Tsujino, N., Mieda, M., Tominaga, M., Yagami, K., Sugiyama, F., Goto, K., Yanagisawa, M., & Sakurai, T. (2003). Hypothalamic orexin neurons regulate arousal according to energy balance in mice. *Neuron*, 38(5), 701–713.
- Zhang, Y., Proenca, R., Maffei, M., Barone, M., Leopold, L., & Friedman, J. M. (1994). Positional cloning of the mouse obese gene and its human homologue. *Nature*, 372(6505), 425–432.
- Zimmerman, C. A., Huey, E. L., Ahn, J. S., Beutler, L. R., Tan, C. L., Kosar, S., Bai, L., Chen, Y., Corpuz, T. V., Madisen, L., Zeng, H., & Knight, Z. A. (2019). A gut-to-brain signal of fluid osmolarity controls thirst satiation. *Nature*, 568(7750), 98–102.
- Zimmerman, C. A., Lin, Y.-C., Leib, D. E., Guo, L., Huey, E. L., Daly, G. E., Chen, Y., & Knight, Z. A. (2016). Thirst neurons anticipate the homeostatic consequences of eating and drinking. *Nature*, 537(7622), 680–684.
