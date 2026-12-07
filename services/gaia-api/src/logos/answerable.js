'use strict';

/**
 * Which open questions are worth keeping.
 *
 * Logos writes open questions every turn, and until now nothing asked whether a
 * question could ever be answered or would ever matter. The store filled up
 * with questions that are really Logos thinking to itself about the turn it
 * just read:
 *
 *   "Did Bo actually start building darkmode after this reply?"
 *   "Was the Spanish sentence about de la Rúa a deliberate test?"
 *   "Waar verwees Bo's eerdere 'Here's the second one' precies naar?"
 *
 * None of those is a question for the person: the answer is in the message, or
 * it is a verdict on what just happened, and neither survives the turn it came
 * from. A question worth keeping is one only the person can answer — an intent,
 * a preference, a plan, a decision still open — or a fact about their world
 * nobody else can supply yet.
 *
 * So the test is two-sided, and both sides are needed:
 *
 *   REFUSED when it is exchange-bound (this message, turn, session or sentence,
 *   so the answer lives in the record) or an exchange-verdict ("was that a
 *   test?", "was the agreement genuine?" — a retrospective judgement on one
 *   utterance), or a record-recall (what was already said, expected or agreed).
 *
 *   KEPT only when it carries a durable marker: it asks for a choice, a
 *   preference, a plan, consent or priority, or it asks what something or
 *   someone *is*. No marker means no reason to believe the answer outlives the
 *   conversation.
 *
 * Deliberately conservative in the direction of FEWER questions. A good
 * question phrased without one of those markers is lost, and that is the price
 * of not drowning the review surface in self-talk. Nothing here judges whether
 * a question is interesting; only whether someone could still answer it later.
 */

const VERDICTS = Object.freeze(['exchange-bound', 'exchange-verdict', 'record-recall', 'not-durable']);

const RULES = Object.freeze([
  {
    id: 'exchange-bound',
    why: 'refers to this exchange, so the answer is in the record, not with the person',
    patterns: [
      // English — a deictic pointer at the message, turn or session.
      /\bthis (?:reply|answer|response|turn|message|conversation|chat|session|block|paragraph|exchange|snippet|transcript|quote)\b/i,
      /\b(?:the|your) (?:previous|last|earlier) (?:one|message|reply|answer|response|turn|sentence|statement)\b/i,
      /\bprevious (?:one|message|reply|answer|response|turn)\b/i,
      /\b(?:in|from) (?:the|this) (?:sentence|message|transcript|quote|snippet)\b/i,
      /\b(?:the|these) (?:lines|words|fragments) (?:above|below)\b/i,
      /\bthese (?:lines|fragments)\b/i,
      /\bunfinished sentence\b/i,
      /\bbefore (?:the )?truncation\b/i,
      /\bthe quoted\b/i,
      /\b(?:refers?|referred|points?|pointed) (?:back )?to ['"\u2018\u201c]/i,
      // Dutch — the same pointer, in the language most turns are in.
      /\bdeze (?:beurt|reactie|sessie|boodschap|zin|regel|vraag|opmerking|passage|update|conversatie)\b/i,
      /\bdit (?:gesprek|antwoord|bericht|blok|verzoek|fragment|zinnetje)\b/i,
      /\b(?:de|het) vorige\b/i,
      /\bvorige (?:beurt|bericht|antwoord|vraag|zin|regel)\b/i,
      /\b(?:hierboven|hieronder|daarboven)\b/i,
      /\bafgebroken (?:zin|bericht|tekst)\b/i,
      /\bvoor de afbreking\b/i,
      /\bde (?:geciteerde|aangehaalde)\b/i,
      /\bde eerdere (?:zin|uitspraak|vraag|opmerking|boodschap|tekst)\b/i,
      /\b(?:verwijst|verwees) .*['"\u2018\u201c]/i,
    ],
  },
  {
    id: 'record-recall',
    why: 'asks what was already said, expected or agreed — the record holds that, not the person',
    patterns: [
      // A past auxiliary plus a speaker plus a speech/mental verb. "mean" is
      // deliberately absent: asking what someone means by a phrase is still a
      // question only they can answer.
      /\b(?:did|does|has|had|was|were) (?:bo|bojan|the user|gaia|logos|the assistant|the model)\b[^?]{0,60}\b(?:say|said|tell|told|expect|expected|think|thought|know|knew|agree|agreed|report|reported|mention|mentioned|decide|decided|ask|asked|share|shared|realise|realize|realised|realized|understand|understood)\b/i,
      /\b(?:is|was) (?:bo|bojan|the user|gaia|logos|the assistant) (?:asking|saying|sharing|testing|trying|joking|probing)\b/i,
      /\bpreviously (?:said|agreed|mentioned|decided|asked)\b/i,
      /\b(?:eerder|al eerder) (?:gezegd|afgesproken|besloten|gemeld|gevraagd|genoemd)\b/i,
      /\b(?:wat|welke) (?:verwachtte|zei|wist|dacht|besloot|meldde) (?:gaia|de assistent|het model|bo)\b/i,
      /\bwaarom (?:zei|vroeg|deelde|noemde) (?:bo|hij|je)\b/i,
    ],
  },
  {
    id: 'exchange-verdict',
    why: 'asks for a verdict on what just happened, not for something the person decides',
    patterns: [
      /\b(?:was|is|were|are) (?:this|that|it) (?:an? )?(?:deliberate|intentional)?\s*(?:test|experiment)\b/i,
      /\b(?:a|an) (?:deliberate|intentional) (?:test|experiment|probe)\b/i,
      /\b(?:testing|probing|checking) (?:gaia'?s?|your|the assistant'?s?|its)\b/i,
      /\bgenuine(?:ly)? (?:agreement|consent|interest|obedience)\b/i,
      /\bmock(?:ing)? obedience\b/i,
      /\bactually (?:said|did|told)\b/i,
      /\b(?:een |de )?test (?:van|voor) (?:gaia|het geheugen|de assistent)\b/i,
      /\bom (?:gaia|het geheugen|de assistent) te testen\b/i,
      /\bmet opzet\b/i,
      /\bexpres\b/i,
      /\bbewust (?:getest|uitgelokt)\b/i,
      /\b(?:feitelijk|daadwerkelijk) (?:zei|gezegd|gedaan)\b/i,
      /\boppervlakkige? (?:instemming|gehoorzaamheid)\b/i,
    ],
  },
]);

/**
 * What makes a question durable: it asks the person for something only they
 * hold (a choice, a preference, a plan, consent, priority) or asks what
 * something *is*. Kept broad on purpose — a false keep costs one card, a false
 * drop costs a question that was never asked.
 */
const DURABLE_MARKERS = [
  // Choice, intent, consent, priority — Dutch.
  /\b(?:wil|wilt|willen|wilde|zou(?:den)? (?:je|hij|bo)|moet|moeten|mag|mogen|liever|voorkeur|bereid|van plan|van zin|kies|kiest|kiezen|besluit|beslissen|besloten|prioriteit|akkoord|goedkeuren|toestemming)\b/i,
  // The same, English.
  /\b(?:want|wants|wanted|should|shall|would|prefer|preference|willing|ready to|plan to|intend|intends|choose|decide|decision|priority|consent|ok to|okay to|approve)\b/i,
  // Asking what a word or phrase someone used means: only they can say.
  /\bbedoel(?:t|de|en)?\b/i,
  /\bmean(?:s|t)?\b/i,
  // What something or someone is — a fact only the person can supply yet.
  /\b(?:wat|wie) (?:is|zijn|was|waren) \b/i,
  /\bwhat (?:is|are|was|were) \b/i,
  /\bwho (?:is|are|was|were) \b/i,
  /\b(?:dezelfde|hetzelfde|same) (?:persoon|mens|thing|person|as)\b/i,
];

/** How many open questions one turn may add. Two is already generous: a turn
 * that raises five questions is Logos thinking out loud, not a turn that left
 * five things open for the person to settle. */
const MAX_OPEN_QUESTIONS_PER_TURN = 2;

/**
 * The verdict for one question text.
 * @param {string} question
 * @returns {{ keep: boolean, rule: string|null, why: string|null }}
 */
function questionVerdict(question) {
  const text = String(question == null ? '' : question);
  if (!text.trim()) return { keep: false, rule: 'empty', why: 'no question text' };
  for (const rule of RULES) {
    if (rule.patterns.some((pattern) => pattern.test(text))) {
      return { keep: false, rule: rule.id, why: rule.why };
    }
  }
  if (!DURABLE_MARKERS.some((pattern) => pattern.test(text))) {
    return {
      keep: false,
      rule: 'not-durable',
      why: 'nothing in it outlives the conversation — no choice, preference, plan or "what is X"',
    };
  }
  return { keep: true, rule: null, why: null };
}

module.exports = { questionVerdict, MAX_OPEN_QUESTIONS_PER_TURN, VERDICTS };
