# Video proof on cards

## Scope and assumptions

A screenshot shows one frame. A short video can show a change that occurs during movement, such as motion blur while a game camera turns.

The turn records the clip with its project's tools. Ottr copies and plays the clip. This is the same proof flow as a screenshot, not a recorder, an editor, or an upload form. A clip does not replace a screenshot that the project requires.

## Report and storage

- Save a silent MP4 or WebM file under `shots/`. Aim for 5 to 15 seconds. The board limits bytes, not duration.
- Pass up to two entries in `report_outcome.videos`. Each entry has a worktree-relative `path` and a plain-text `description`. Describe what changes during playback for a reviewer who cannot see the clip.
- Each file has a 6 MiB limit. Ottr requires a regular file, a supported extension, and a matching container header. Ottr does not decode or transcode the file.
- The board uses anchored file reads and writes. It does not follow symlinks. It copies only files that the report names. It keeps the source file in the worktree and ignores clips when it looks for screenshots.
- The board stores clips by content in the task's media directory. An exact duplicate does not add a clip. A card holds up to four clips. The turn log names files that the board cannot attach. A rejected clip does not remove a screenshot or a previously saved clip.
- The SQLite and PostgreSQL stores add `tasks.videos` as JSON text. A row from an older board has an empty list. Each new entry stores the generated `name` and the `description`, not the source path.
- Classic turns use their shared worktree. A microVM turn passes files under `shots/` through its existing terminal record. The guest gives the report and screenshots priority within the 16 MiB file limit. Only the microVM terminal record can use the separate bounded line size. The ordinary output limit stays at 4 MiB.

## Playback

The card drawer shows **Videos** next to **Screenshots** when a card has clips. A clip has native controls, its text description, and no autoplay. The player requests the file from the same origin. The screenshot gallery stays unchanged.

`GET /api/projects/:project/tasks/:id/videos/:name` requires the same access as a screenshot. The file name must appear in that card's clip list. The response has a fixed video MIME type and does not permit MIME sniffing. The route supports full responses and one byte range for playback and seeking. An unsatisfiable byte range returns `416`. `HEAD` returns file size and type without a body. The limited-key API does not expose the route or the clip list.

## Acceptance

1. Report a clip and a screenshot together. The turn copies both from the worktree and stores their references. Open the drawer again after a reload and play the clip. Seek within it and open the screenshot at full size.
2. Report a duplicate, a missing file, a file with the wrong header, an oversized file, and a path outside `shots/`. Check the stored clips and the turn log. A video alone does not satisfy the screenshot rule.
3. Check an existing task on the upgraded store, a valid full and partial response, and an unavailable clip. Check that the route refuses a file that the card does not own and a symlink.
4. Pass a clip through the guest, the VM relay, and the board reader. Use a record that exceeds the ordinary line limit. Check that an ordinary oversized line still does not pass.
5. Record a clip during the Tannwald motion-blur task when that project and its renderer are available. Pass the file to the isolated browser check in the development guide. Confirm that the blur is visible during movement. A generated motion clip can verify Ottr's playback path, but it does not verify Tannwald.

## Non-goals

- Browser or game capture in Ottr, audio proof, transcoding, and remote video URLs.
- A new limited-key API permission, a format detector for all video containers, or any change to the screenshot requirement.
