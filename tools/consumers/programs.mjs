// Scripts shared by the Node.js and browser consumers, with the results every conforming runtime produces.
const BACKSLASH = '\\';

/** A BASIC-only program: arithmetic, strings, Sin, integer division, a seeded Rnd and a Sleep. */
export const EVAL_PROGRAM = `Version 1.0
Event Out(ByVal S As String)
Public Sub Main()
    Dim I As Integer, T As Double, S As String
    For I = 1 To 10
        T = T + I * I
    Next
    S = "sum=" & T & ";" & UCase("ab") & Mid("hello", 2, 3) & ";" & Len("Příliš")
    RaiseEvent Out(S)
    RaiseEvent Out(CStr(Sin(0.5)))
    RaiseEvent Out(CStr(7 ${BACKSLASH} 2) & " " & CStr(-7 Mod 3) & " " & CStr(2 ^ 10) & " " & CStr(Round(Pi, 4)))
    Randomize 42
    RaiseEvent Out(CStr(Int(Rnd() * 1000)))
    Sleep 250
    RaiseEvent Out("slept")
End Sub
`;

export const EVAL_EXPECTED = ['sum=385;ABell;6', '0.479425538604203', '3 -1 1024 3.1416', '413', 'slept'];

/** A script driving the host character `helper`. */
export const HOST_SCRIPT = `Version 1.0
Event Said(ByVal Text As String)
Public Sub Main()
    Dim G As Character
    Set G = HostCharacter("helper")
    G.Show
    RaiseEvent Said("shown")
    G.Speak "Hello there"
    G.Wait 500
    G.Play "Greet"
    RaiseEvent Said("done")
End Sub
`;
