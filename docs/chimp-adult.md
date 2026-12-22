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
