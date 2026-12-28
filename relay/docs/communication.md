# Communication policy

Relay follows the principles of **ISO 24495-1:2023, Plain language, Part 1**. This applies to plans, tasks, questions, findings, reviews, errors, reports and this documentation.

The standard is a guide for design and evaluation here. Relay is **not certified**, and nobody has assessed its formal conformity.

## The four principles

| Principle | Question | How Relay applies it |
| --- | --- | --- |
| Relevant | Does the reader get what they need, and nothing else? | Each role has a named reader. Each package holds only the evidence for one task. |
| Findable | Can the reader find it at once? | The result comes first. Sections have fixed names. Findings cite file and line. |
| Understandable | Does the reader understand it? | Short sentences, one idea each, the same word for the same thing |
| Usable | Can the reader act on it? | Criteria can be measured. Errors name the cause and the next step. |

Every agent gets the same rules from `prompts/shared/communication.md`. The build copies them into each agent file.

## What stays exact

Relay never simplifies code, commands, identifiers, paths, configuration values, API contracts, numbers or error messages. Agents exchange structured data that follows JSON Schemas. The language rules apply only to the prose inside. Reports use the language of the objective, and identifiers stay in English.

## Automatic checks

Code, not a model, checks each result:

- An acceptance criterion must be measurable. "Works properly" is refused, and the Boss must correct the plan.
- A finding needs a source, and the host checks it.
- An incomplete result must say what stopped it.
- A failed review must name something to correct.
- Sentences longer than 35 words and words without information, such as "seamless", are counted.

The first four affect what happens next. The last one appears only as a note in the report. Relay keeps wording apart from correctness and never pays for another model call to improve wording. `communication.checks: false` turns off the wording notes.

## Evaluate with readers

Automatic checks measure text. Only readers can show whether a document works. Test after each larger change to prompts or reports.

**Who:** three to five people for each group of readers.

| Readers | Document | Tasks |
| --- | --- | --- |
| Developers who use Relay | Final report of a run | "Is the change proven? By what?" "What would you do next?" |
| Developers whose run stopped | Report of a blocked run | "Why did it stop?" "Continue the run." |
| Team leads | Plan | "Which files will change?" "How will you know that task 2 is finished?" |
| People who evaluate the plugin | README | "Install it and answer a question about a project." |

**How:**

1. Use real reports, including failures. Remove private data.
2. Give the reader the document and one task. Do not explain anything.
3. Note whether they find the answer, how long it takes, and where they stop or read again.
4. Ask them to repeat the main outcome in their own words.
5. Ask which part they did not need, and what was missing.

**Goals to start with.** Adjust them to your team.

| Measure | Goal |
| --- | --- |
| Readers who state the outcome correctly | 9 of 10 |
| Time to find the outcome | under 10 seconds |
| Readers who choose a workable next step | 8 of 10 |
| Readers who mistake an assumption for a fact | none |

Change the prompt or the report template when two readers fail in the same place. Then test again with new readers. Nobody has done such a test for version 0.1 yet.
