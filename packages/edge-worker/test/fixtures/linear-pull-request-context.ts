export const PR_ID = "11111111-2222-4333-8444-555555555555";

// Mirrors the captured Linear promptContext shape (fields trimmed).
export const realPromptContext = `<conversation>
<author name="Test User"/>
<user-prompt>See https://github.com/evil/other/pull/9 for an example</user-prompt>
</conversation>
<pull-request-context>
<pull-request id="${PR_ID}" number="1642">
<title>Shape probe</title>
<url>https://github.com/cyrusagents/cyrus-hosted/pull/1642</url>
<repository><id>r1</id><owner>cyrusagents</owner><name>cyrus-hosted</name><url>https://github.com/cyrusagents/cyrus-hosted</url></repository>
<source-branch>feature</source-branch>
<target-branch>main</target-branch>
<description>Supersedes https://github.com/cyrusagents/cyrus-hosted/pull/1</description>
<checks><check><url>https://github.com/cyrusagents/cyrus-hosted/pull/1642/checks</url></check></checks>
</pull-request>
</pull-request-context>`;
