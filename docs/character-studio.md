# Review the adult chimp in Character Studio

Run `pnpm dev` and open `/src/render/creatures/harness.html?mode=studio`. To include Character Studio in a preview build, run `CHARACTER_STUDIO=1 pnpm build` followed by `pnpm preview`.

1. Use **Face**, **Front**, and **Neutral** to compare the lids, eyes, and muzzle. Move **Eye closure** from open to closed to inspect the lid seam.
2. Use **Three-quarter** and **Rim light** to inspect fur direction and silhouette. Toggle **Silhouette groom** to see what the separate groom contributes. Use **Coat** to compare dry and rain-darkened fur without changing the pose.
3. Use **Walk**, **Forage**, **Partner groom**, **Fight**, **Pant-hoot**, **Display**, or **Climb** with **Rig overlay** to inspect bends and contact. The overlay reads the skin matrices used by the rendered mesh. The floor grid marks 0.25 m intervals.
4. Use **Step 1 frame** to inspect a contact. To return to the same frame in a second build, keep the pose, view, and frame in the URL. For example, `?mode=studio&shot=walk&view=side&frame=72` holds the seventy-second frame after warm-up.

Record the asset ID, build, pose, view, frame, coat and lighting with each comparison. The recovered adult preview adds 1,800 curved guard-hair cards at runtime. Dry hair has more loft, wet tips sit closer to the skin, and a grooming stroke compresses hairs within reach. The authored GLB keeps its original groom and can still be reviewed separately. The recovered adult GLB at commit `66ae4d67` matches the copy at `35703314` byte for byte. The latter commit also contains the original `scripts/assets/build-chimps.ts` recipe and its geometry, groom, and morph generators.
