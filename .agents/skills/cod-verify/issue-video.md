# Attach a critical regression video

Use one existing issue for the confirmed critical failure and related symptoms. Never create an incident or upload a sample to test this procedure.

1. Reproduce in isolation with invented data. Review the entire exported clip, including pointer, input overlay, transitions and final frame. Check its filename, metadata and streams for private details. Re-record if anything is unsafe. Keep raw captures, traces and logs private. Use a short silent H.264 MP4 under 10 MB for [GitHub playback](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/attaching-files).
2. Set `issue` to the numeric issue number, `clip` to the reviewed export and `summary` to a public-safe description of the build, workspace type, action and expected versus actual outcome. Confirm the title and exact `https://github.com/cod-editor/cod/issues/$issue` destination. Check existing comments for the same evidence.

```sh
gh issue view "$issue" --repo github.com/cod-editor/cod --json url,title,comments
gh issue comment --help
```

3. Only when publishing the real finding, use [GitHub CLI attachments](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli) with push access. The following command uploads immediately. There is no dry run. The CLI appends the video URL on its own line for inline playback.

```sh
gh issue comment "$issue" --repo github.com/cod-editor/cod --body "$summary" --attach "$clip"
```

4. Open the returned comment permalink on that issue and play through the failure. Record the verified permalink in the release check. If the reply is lost or the command fails, read the issue and comments again before retrying. Reuse an existing upload URL on its own line when available. If `--attach` is unavailable, use GitHub’s issue comment attachment picker with the same reviewed file. If blocked, report the missing evidence and reason. Never substitute a raw capture.
5. Delete disposable captures and exports after verification or on stopping. Keep only the result and verified link.

Offline check with `gh` 2.100.0 and a network-isolated fixture confirmed the MP4 bytes, standalone URL and issue comment target. Only playback on a real finding verifies GitHub’s player.
