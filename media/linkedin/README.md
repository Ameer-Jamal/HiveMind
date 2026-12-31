# HiveMind in 20 seconds

A silent LinkedIn video showing how a developer could investigate a failing build, review a proposed fix and save the result. The workflow is an illustration. Rendering never contacts an assistant or runs a pipeline.

## Make a post

From this directory with Node.js 22 and npm, run:

```sh
npm ci
npm start
```

Edit [the story](src/story.js) and preview it in Remotion Studio. Run `npm run render` to create `out/HiveMind.mp4` at 1080 × 1350, 30 fps. Upload that file as a native LinkedIn video. The output and generated assets stay local.

## Adapt the sequence

- The opening question appears immediately. The diagram builds at 3 seconds, the example runs from 7.4 to 16.5 seconds, and the closing card fades back to the opening.
- Each step contains its start time in seconds, source, result and highlighted module index. Use -1 for Codex and -2 for human approval. This layout fits three clients, five tools and eight steps. Keep the copy short and preview every step at mobile size.
- [The composition](src/index.jsx) controls layout, timing and color. [Asset preparation](prepare.mjs) reads the existing HiveMind banner and installed packages. Chrome on macOS is detected automatically. Set `REMOTION_BROWSER_EXECUTABLE` to override the browser path.

The film uses Geist, Lucide and LobeHub icons. Product marks belong to their respective owners. Check [Remotion licensing](https://www.remotion.dev/license) before reusing this project commercially.
