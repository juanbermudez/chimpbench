# Review an adult chimp export

Run from the repository root with the project dependencies installed. The first command reviews the [manifest](../public/assets/manifest.json) adult. The second keeps an edited GLB and its results separate.

```sh
node --import tsx scripts/assets/review-chimp.ts
node --import tsx scripts/assets/review-chimp.ts --candidate artifacts/edit.glb --out artifacts/edit-review
```

Open `artifacts/chimp-adult/brief.md` for the shots and `review.json` beside it for measurements, hashes and the rig. Exit 0 passes the CPU checks. Exit 2 reports the first problem. A rejected export replaces both reports in the selected directory. The command leaves the GLB and manifest alone.

## Edit the review

Copy the [blueprint](../scripts/assets/inputs/chimp-adult.blueprint.json) and pass `--blueprint path/to/copy.json`. Edit `poses`, `seed`, `parts` or `handoff` to direct the next pass. Keep the reference hash and body bind dimensions fixed when comparing candidates. The receipt also records the full silhouette including the groom.

- **Reference.** The five meshes came from [the recovered adult](../public/models/chimp/male-lod3.6db6770a1d6838ea.glb) at commit `0a153256`. Commit `35703314` contains the same GLB and the named generator, `scripts/assets/build-chimps.ts`. Record the generator and license in the candidate root's `extras.chimpbench`.
- **Runtime.** [The loader](../src/render/creatures/hero-gltf.ts) owns ABI 2 and the hard budgets. [The rig](../src/render/creatures/rig.ts) owns the pivots. Socket positions come from the GLB landmarks. The review uses [runtime clips](../src/render/creatures/poses.ts) and the 22-year-old male morph at unit size, before the scene multiplier.
- **Proposals.** Socket parents, required weighted bones, shot timing and `reviewLimitsM` are editable art checks. All distances use metres. For two strides the review checks ground probes and vertices with over half their weight on each hand or foot chain. Drift tracks the same lowest vertex from touchdown, with forward travel added and contact locks off.

## Inspect the candidate in WebGPU

Use the same camera and pose for both exports. Follow the brief through the neutral views, blink, planted steps and groom pass in [Character Studio](character-studio.md). Record the candidate hash and captures together. Check visible closure, foot contact and card edges in motion. Record visual findings alongside the CPU receipt.

This adapts the supplied War Dogs asset blueprint and production prompts. The separate model, animation and effects passes follow [OpenAI's character workflow](https://openai.com/index/next-generation-game-development/#from-concept-art-to-animated-characters).

## Author the next adult

Use [the script-built hero](../scripts/build-hero-chimp-glb.ts) as the editable starting mesh. It has more geometry at the elbows, ears and fingers. The current blueprint measures the recovered adult. Once the new sculpt is approved in neutral views, write its own reference and keep the recovered receipt for comparisons.

1. Export the five ABI 2 parts. Carry forward the eye and mouth assets. Model the lid loops into the new face and author their blink shapes. Weight the lips and brow so expressions can move them.
2. Reserve mesh density for the visible joints, knuckles, face and ear rims. Reduce hidden skin geometry before spending those triangles on groom cards. Set clump direction and length by body region. Inspect the chin and shoulder silhouette under rim light.
3. Check shoulder deformation with a raised arm, food pickup and bite contact, and resting hands. Replay walking, grooming, sharing, mating and climbing to catch changes in pose clearance. Use the asset review and Character Studio, then compare the same poses inside the forest.
4. Measure the finished draw against the existing 102,000-triangle focal limit and profile the WebGPU replay. The exploratory 6,500-card groom exceeded that limit. About 5,800 cards is an unverified estimate after simplifying the skin underneath.
