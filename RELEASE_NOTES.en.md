JARVIS v1.0.3

This update is about stability. It fixes the assistant working out dates such as "tomorrow" or "next Wednesday" wrongly, lets you stop a request that is running, and fixes many cases where sign-in, Calendar, mail sync or voice did nothing or showed the wrong message.

New
- Dates counted by JARVIS: when you say "tomorrow", "the day after tomorrow", "next Wednesday", "the 5th of next month" or "New Year's Day" in chat or by voice, JARVIS works out the actual date on this Mac and gives it to the AI with your message, instead of leaving the AI to work it out. If a phrase can mean two days (for example "next Friday"), JARVIS gives the AI both dates, so that the assistant can check with you when it is not clear which one you mean.
- Stop a request: while the assistant is working, the Send button becomes "Stop this request". Anything already carried out before you stopped, such as a calendar event or a draft, is not undone, and the assistant says so in its reply.
- Diagnostic log: JARVIS keeps a log file on this Mac (~/Library/Logs/com.jarvis.app/jarvis.log) with the kind of each error and events such as starting and updating, so that you can report a problem to us. See Privacy below.

Fixes
- Assistant: when the AI cannot answer for a moment, the error card offers Retry and no longer asks JARVIS AI users to add an API key; long replies from a local model are no longer cut off after 120 seconds; when a Google tool fails, the assistant says why; asking for calendar events from a date more than a week ahead no longer fails; a request that begins with "search for" is carried out instead of being answered with a summary of earlier chat.
- Approval cards: after a card nobody answered times out, the other cards of the same round no longer wait two minutes each; forgetting memories by keyword asks you first when more than one matches.
- Account: signing in from the sidebar or Settings > Account shows that it is waiting, can be cancelled, and says why when it does not finish; after you sign in, if you have not chosen an AI, JARVIS switches to JARVIS AI at once, and the notice says where your requests are sent; the account menu in the sidebar no longer closes as soon as you click it.
- JARVIS AI: after one failed status check, the JARVIS AI option no longer disappears from first-run setup and Your AI, and you can retry.
- Google: when Google ends your sign-in early, syncing the calendar, creating an event or archiving an email renews it and tries once more instead of showing "UNAUTHORIZED"; if that fails too, the page asks you to reconnect.
- Calendar: without Google Calendar connected, the Calendar page says so and offers to connect it instead of showing "No events today", and tasks and email follow-ups due today are still listed; after Google withdraws the connection, Reconnect opens the Google sign-in at once; when the main account has no Calendar permission and another mailbox supplies the calendar, the page no longer keeps showing an error.
- Mail: a newly connected mailbox starts its first sync by itself; one message that cannot be downloaded, or has no sender, no longer fails the whole inbox sync; when no mail can be downloaded at all, the sync is recorded as failed; follow-ups from two different senders on the same free email service are no longer treated as duplicates.
- Home: while your mail has not been sorted, Home no longer says "Nothing needs you today"; after the setup guide connects a mailbox, Home shows that mailbox's results.
- Voice: when voice cannot be used, or a recording does not become a request, JARVIS says why; a voice turn always returns to idle however it ends; long replies are read out in full.
- Window: after you close the window, clicking the Dock icon shows JARVIS again; an error in one part of the screen no longer blanks the whole window; turning wallpaper mode off from the menu bar is remembered the next time JARVIS opens.
- Updates: when an update fails to download three times, JARVIS no longer waits until it is reopened and tries again every six hours.
- Automations: each scheduled job has a time limit, and one failing job no longer stops the others.
- Language: many error messages for sign-in, mail, sync and voice now follow the interface language.

Changes
- A voice recording that reaches its time limit (about 30 seconds) is stopped and nothing is sent; press again and say it more briefly. Before, the microphone stayed open until you pressed again.
- The global shortcut Cmd+Shift+W is taken only while wallpaper mode is on, and is left to other apps the rest of the time.
- System commands the assistant runs have a 60-second limit and are stopped when it passes.

Privacy
- The diagnostic log stays on this Mac; JARVIS does not upload it. It records the kind of each error and operational details such as starting and updating. It is not meant to hold the content of your mail, calendar, conversations or voice, and every line is checked for such text before it is written. You can delete the file at any time.
- Dates are counted on this Mac. The dates are sent to the AI you chose together with your message; nothing else new is sent.
