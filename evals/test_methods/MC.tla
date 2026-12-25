---- MODULE MC ----
EXTENDS ReviewLease
NoSkew == [h \in Hosts |-> 0]
CONSTANTS a, b, c
Fast(n) == [h \in Hosts |-> IF h = a THEN n ELSE 0]
Fast1 == Fast(1)
Fast2 == Fast(2)
Fast3 == Fast(3)
====
