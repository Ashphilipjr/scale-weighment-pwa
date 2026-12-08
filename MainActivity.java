package com.example.scaleapp;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ScaleTcpPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
