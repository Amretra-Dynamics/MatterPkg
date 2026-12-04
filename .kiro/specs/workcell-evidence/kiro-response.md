**Adversarial Tests**

(a) Gripper Replacement with Stale Payload Binding
A new gripper installs with the same nominal rating. The resolver reuses the prior payload binding because ratings match. Verdict: FAIL. Payload bindings must be invalidated on hardware configuration change, not just on rating change. Matching nominals do not establish evidence continuity across distinct physical units.

(b) Controller Reports Success, Block in Wrong Bin
The controller emits a success signal. Independent task evidence places the target block in the wrong bin. Verdict: FAIL. Controller self-report cannot override contradicting independent evidence. The resolver must treat conflicting external observation as authoritative over internal status signals.

(c) Missing or Stale Independent Object Evidence After Controller Success
The controller reports success. Independent object evidence is absent or timestamped before the operation began. Verdict: FAIL. Absent or stale evidence is not confirmatory. The resolver must require fresh independent evidence within a valid post-operation window.

**Subtle False Positive**
A resolver that accepts a valid payload binding plus controller success as sufficient for task confirmation will pass internal consistency checks while silently ignoring the independent evidence requirement entirely.

**Invariant for Developers**
Controller success is a necessary input, never a sufficient one. Every confirmed outcome must be corroborated by independent evidence that postdates the operation and is bound to the current hardware configuration.
