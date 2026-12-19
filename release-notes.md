V.I.P.E.R. 5.9.0 - Discovery Tracker, NCMEC CVIP reports, new case navigation and Mobile Parser maps

- New case navigation: tabs grouped into categories, a breadcrumb, and an Add Module window.
- New Discovery Tracker on the Prosecution tab tracks what the DA has received and what is outstanding.
- New NCMEC CVIP submissions for ICAC cases, with the official PDF.
- Mobile Parser: locations open on a map; app records are grouped by app.
- Discovery Tracker: drop in a Prosecution Report PDF, evidence or records system CSV exports, DA portal emails or attachment lists, and property lists. Each file is kept in the case's Discovery Imports folder with a SHA-256 hash.
- Statuses only move forward, and an import never overwrites an item you have locked.
- The tracker also reads the rest of the case (warrants, provider returns, phone extractions, exams, evidence, kits, people and reports) and offers expected items in a "From VIPER case data" review. Untick anything you don't want and it is not offered again. VIPER never marks an item as discovered on its own.
- Warrant, evidence, exam and phone extraction cards show their discovery status, and Show in VIPER jumps from a tracker item to the card it came from.
- Make a witness list PDF from the case's people and officers, fill the intake checklists, and open email drafts in your own mail program. Nothing is sent from VIPER.
- NCMEC CVIP: build submissions from the Victims tab or from a victim's page, then preview, print or export the PDF. Exports and prints are recorded in the audit log.
- CVIP is available on cases marked ICAC. The ICAC box on New Case appears when Settings > ICAC Task Force Reporting is on.
- Mobile Parser map: places, where the phone was at a given time, what was near a spot, a day replay and map layers. Every time shows which clock it uses. The table view is one click away.
- Mobile Parser app records: cards for each app, feature tabs, a day timeline, a note reader and chat views.
- Mobile Parser: thumbnail blur is now off by default (tick Blur thumbnails in the gallery to turn it on), videos show a still frame, and the right-hand panel folds to a narrow rail.
- Cellebrite: reads iOS full file system extractions (EXTRACTION_FFS bundles). Passcode and PIN values are left out.
